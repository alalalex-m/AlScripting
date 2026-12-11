// TLS 1.2 PSK 客户端 —— 只做「远程配对隧道监听」这一种用法。
//
// 背景：3.3.0 起 Scripting 不再提供 VPN.localDevVPN，原生隧道没了。实测设备那端的
// 隧道监听仍然接受 PSK 套件，所以这里自己把 TLS 1.2 记录层跑起来。
//
// 只实现握手 + AES-CBC 记录层，别的（证书、ALPN、重协商）一概不做：
//   - 套件：0x00af = TLS_PSK_WITH_AES_256_CBC_SHA384（设备实测只选这个）
//          0x008c = TLS_PSK_WITH_AES_128_CBC_SHA256（兜底）
//   - WebCrypto 在这台设备上不支持 AES-CBC，所以走 node:crypto 的 createCipheriv
//
// 术语对齐 RFC 4279 / 5246：premaster = uint16(N) ‖ N个0 ‖ uint16(N) ‖ PSK

import { Buffer } from "node:buffer"
import { createCipheriv, createDecipheriv, createHash, createHmac } from "node:crypto"
import { BufferedReader, withTimeout, type ByteStream } from "./stream"

const CONTENT_CHANGE_CIPHER_SPEC = 20
const CONTENT_ALERT = 21
const CONTENT_HANDSHAKE = 22
const CONTENT_APPLICATION_DATA = 23

const HANDSHAKE_CLIENT_HELLO = 1
const HANDSHAKE_SERVER_HELLO = 2
const HANDSHAKE_SERVER_KEY_EXCHANGE = 12
const HANDSHAKE_SERVER_HELLO_DONE = 14
const HANDSHAKE_CLIENT_KEY_EXCHANGE = 16
const HANDSHAKE_FINISHED = 20

interface Suite {
  id: number
  macLength: number
  keyLength: number
  hash: "sha256" | "sha384"
}

/** 设备实测只认这四个字节里的前两个；顺序即优先级。 */
const SUITES: Suite[] = [
  { id: 0x00af, macLength: 48, keyLength: 32, hash: "sha384" },
  { id: 0x008c, macLength: 32, keyLength: 16, hash: "sha256" },
]

const ALERT_NAMES: Record<number, string> = {
  0: "close_notify",
  10: "unexpected_message",
  20: "bad_record_mac",
  40: "handshake_failure",
  42: "bad_certificate",
  47: "illegal_parameter",
  70: "protocol_version",
  71: "insufficient_security",
  80: "internal_error",
  109: "unknown_psk_identity",
  115: "unknown_psk_identity",
}

/** node:crypto 与 Buffer 返回 ArrayBufferLike，统一收成 Uint8Array。 */
// 这台构建的 TS 库把 Uint8Array 标成 Uint8Array<ArrayBufferLike>，与 node:crypto 的
// Buffer 签名对不上。运行时没任何问题，所以这里用 any 收口，别在类型上纠缠。
function bytes(value: any): Uint8Array {
  if (value instanceof Uint8Array) return Uint8Array.from(value)
  return new Uint8Array(value as ArrayBuffer)
}

function toBuffer(data: Uint8Array): any {
  return Buffer.from(data as unknown as Uint8Array<ArrayBuffer>)
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function u16(value: number): Uint8Array {
  return new Uint8Array([(value >> 8) & 0xff, value & 0xff])
}

function hmac(hash: string, key: Uint8Array, data: Uint8Array): Uint8Array {
  const mac = createHmac(hash, toBuffer(key))
  mac.update(toBuffer(data))
  return bytes(mac.digest())
}

/**
 * TLS 1.2 PRF（P_hash）。
 *
 * 只支持 HMAC 版，不涉及 TLS 1.0/1.1 的 MD5 拼接。
 */
function prf(hash: "sha256" | "sha384", secret: Uint8Array, label: string, seed: Uint8Array, length: number): Uint8Array {
  const labelSeed = concat(new TextEncoder().encode(label), seed)
  const out = new Uint8Array(length)
  let written = 0
  let a = hmac(hash, secret, labelSeed)
  while (written < length) {
    const block = hmac(hash, secret, concat(a, labelSeed))
    const take = Math.min(block.length, length - written)
    out.set(block.subarray(0, take), written)
    written += take
    a = hmac(hash, secret, a)
  }
  return out
}

/** 记录层 MAC 的序列号是 8 字节大端。 */
function seqBytes(seq: number): Uint8Array {
  const out = new Uint8Array(8)
  let value = seq
  for (let i = 7; i >= 0; i--) {
    out[i] = value % 256
    value = Math.floor(value / 256)
  }
  return out
}

function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const cipher = createCipheriv(`aes-${key.length * 8}-cbc`, toBuffer(key), toBuffer(iv))
  cipher.setAutoPadding(false)
  return bytes(Buffer.concat([cipher.update(toBuffer(data)), cipher.final()]))
}

function aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const decipher = createDecipheriv(`aes-${key.length * 8}-cbc`, toBuffer(key), toBuffer(iv))
  decipher.setAutoPadding(false)
  return bytes(Buffer.concat([decipher.update(toBuffer(data)), decipher.final()]))
}

export interface TlsPskInfo {
  suite: number
  clientRandom: Uint8Array
  serverRandom: Uint8Array
  masterSecret: Uint8Array
}

/**
 * 已建立的 PSK 加密流。
 *
 * 与项目里的 ByteStream 同形，方便直接顶替隧道连接使用。
 */
export class TlsPskStream {
  private clientSequence = 0
  private serverSequence = 0
  private buffer: Uint8Array = new Uint8Array(0)
  private closed = false
  /** 握手阶段的明文（handshake 消息原文），用于计算 Finished。 */
  private transcript: Uint8Array = new Uint8Array(0)

  constructor(
    private readonly reader: BufferedReader,
    private readonly stream: ByteStream,
    private readonly suite: Suite,
    private readonly clientMacKey: Uint8Array,
    private readonly serverMacKey: Uint8Array,
    private readonly clientKey: Uint8Array,
    private readonly serverKey: Uint8Array,
    readonly info: TlsPskInfo,
    readonly masterSecret: Uint8Array,
  ) {}

  /** 读应用数据，至少返回 1 字节；连接关闭时抛错。 */
  async read(max: number): Promise<Uint8Array> {
    while (this.buffer.length === 0) {
      if (this.closed) throw new Error("隧道已关闭")
      await this.readOneRecord()
    }
    const take = Math.min(max, this.buffer.length)
    const out = this.buffer.subarray(0, take)
    this.buffer = this.buffer.subarray(take)
    return out
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("隧道已关闭")
    await this.writeRecord(CONTENT_APPLICATION_DATA, data)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      // 发个 close_notify 再断，让设备那头干净收尾。
      await this.writeRecord(CONTENT_ALERT, new Uint8Array([0x01, 0x00]))
    } catch {
      // 发不出去就直接关。
    }
    try {
      await this.stream.close()
    } catch {
      // 已经断了
    }
  }

  // ── 记录层 ───────────────────────────────────────────────────────────────

  private async readOneRecord(): Promise<void> {
    const header = await withTimeout(this.reader.readExact(5), 30000, "等 TLS 记录超时")
    const type = header[0]
    const version = (header[1] << 8) | header[2]
    const length = (header[3] << 8) | header[4]
    if (length <= 0 || length > 18432) throw new Error(`TLS 记录长度异常：${length}`)
    const payload = await withTimeout(this.reader.readExact(length), 30000, "读 TLS 记录超时")

    if (version !== 0x0303 && version !== 0x0301) {
      // 设备有时把记录版本写 0x0301，内容仍是 TLS 1.2；不因此判错。
    }

    if (type === CONTENT_CHANGE_CIPHER_SPEC) return
    if (type === CONTENT_ALERT) {
      const description = payload.length >= 2 ? payload[1] : 0
      throw new Error(`设备发来 TLS Alert ${description}（${ALERT_NAMES[description] ?? "未知"}）`)
    }

    const plain = this.decryptRecord(type, payload)
    if (type === CONTENT_APPLICATION_DATA) {
      this.buffer = concat(this.buffer, plain)
      return
    }
    if (type === CONTENT_HANDSHAKE) {
      // 握手后正常不该再有；出现就当应用数据吞掉，避免卡死。
      this.buffer = concat(this.buffer, plain)
      return
    }
  }

  private decryptRecord(type: number, record: Uint8Array): Uint8Array {
    const iv = record.subarray(0, 16)
    const ciphertext = record.subarray(16)
    if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
      throw new Error(`TLS 密文长度异常：${ciphertext.length}`)
    }
    const plain = aesCbcDecrypt(this.serverKey, iv, ciphertext)

    const paddingLength = plain[plain.length - 1]
    const contentEnd = plain.length - paddingLength - 1 - this.suite.macLength
    if (contentEnd < 0) throw new Error("TLS 记录填充非法")

    const content = plain.subarray(0, contentEnd)
    const mac = plain.subarray(contentEnd, plain.length - paddingLength - 1)
    const expected = hmac(
      this.suite.hash,
      this.serverMacKey,
      concat(seqBytes(this.serverSequence), new Uint8Array([type, 0x03, 0x03]), u16(content.length), content),
    )
    this.serverSequence += 1

    if (mac.length !== expected.length) throw new Error("TLS MAC 长度不符")
    // 别用 === 比字节数组，逐字节比并做定时安全处理意义不大——这里只是自检。
    for (let i = 0; i < mac.length; i++) {
      if (mac[i] !== expected[i]) throw new Error("TLS 记录 MAC 校验失败（密钥或序列号不对）")
    }
    return content
  }

  private async writeRecord(type: number, content: Uint8Array): Promise<void> {
    const mac = hmac(
      this.suite.hash,
      this.clientMacKey,
      concat(seqBytes(this.clientSequence), new Uint8Array([type, 0x03, 0x03]), u16(content.length), content),
    )
    this.clientSequence += 1

    const body = concat(content, mac)
    const paddingLength = (16 - ((body.length + 1) % 16)) % 16
    const padded = new Uint8Array(body.length + paddingLength + 1)
    padded.set(body, 0)
    padded.fill(paddingLength, body.length)

    const iv = crypto.getRandomValues(new Uint8Array(16))
    const sealed = aesCbcEncrypt(this.clientKey, iv, padded)
    const record = concat(new Uint8Array([type, 0x03, 0x03]), u16(iv.length + sealed.length), iv, sealed)
    await this.stream.write(record)
  }

  // ── 握手阶段用 ───────────────────────────────────────────────────────────

  /** 握手期间按明文读一条记录，返回 (type, payload)。 */
  private async readPlainRecord(): Promise<{ type: number; payload: Uint8Array }> {
    const header = await withTimeout(this.reader.readExact(5), 20000, "等 TLS 记录超时")
    const type = header[0]
    const length = (header[3] << 8) | header[4]
    const payload = length > 0 ? await withTimeout(this.reader.readExact(length), 20000, "读 TLS 记录超时") : new Uint8Array(0)
    if (type === CONTENT_ALERT) {
      const description = payload.length >= 2 ? payload[1] : 0
      throw new Error(`设备在握手阶段拒绝：Alert ${description}（${ALERT_NAMES[description] ?? "未知"}）`)
    }
    return { type, payload }
  }

  private async writePlainRecord(type: number, payload: Uint8Array): Promise<void> {
    await this.stream.write(concat(new Uint8Array([type, 0x03, 0x03]), u16(payload.length), payload))
  }

  /** 握手消息原文（含 4 字节头），累进 transcript。 */
  private appendTranscript(message: Uint8Array): void {
    this.transcript = concat(this.transcript, message)
  }

  private transcriptHash(): Uint8Array {
    return sha(this.suite.hash, this.transcript)
  }

  /** 握手阶段攒下的明文消息，Finished 要拿它算摘要。 */
  setTranscript(transcript: Uint8Array): void {
    this.transcript = transcript
  }

  /** 握手收尾：发 CCS + Finished，收设备 CCS + Finished 并校验。 */
  async finishHandshake(): Promise<void> {
    const clientVerify = prf(this.suite.hash, this.masterSecret, "client finished", this.transcriptHash(), 12)
    const finishedMessage = concat(
      new Uint8Array([HANDSHAKE_FINISHED, 0, 0, clientVerify.length]),
      clientVerify,
    )

    await this.writePlainRecord(CONTENT_CHANGE_CIPHER_SPEC, new Uint8Array([0x01]))
    // 第一条加密记录：序列号从 0 开始
    await this.writeRecord(CONTENT_HANDSHAKE, finishedMessage)
    this.appendTranscript(finishedMessage)

    // 设备的 CCS + Finished
    const expectedServer = prf(this.suite.hash, this.masterSecret, "server finished", this.transcriptHash(), 12)
    let gotCcs = false
    let gotFinished = false
    for (let i = 0; i < 4 && !gotFinished; i++) {
      const header = await withTimeout(this.reader.readExact(5), 20000, "等设备握手收尾超时")
      const type = header[0]
      const length = (header[3] << 8) | header[4]
      const payload = length > 0 ? await withTimeout(this.reader.readExact(length), 20000, "读设备握手收尾超时") : new Uint8Array(0)

      if (type === CONTENT_CHANGE_CIPHER_SPEC) {
        gotCcs = true
        continue
      }
      if (type === CONTENT_ALERT) {
        const description = payload.length >= 2 ? payload[1] : 0
        throw new Error(`设备在 Finished 阶段报错：Alert ${description}（${ALERT_NAMES[description] ?? "未知"}）`)
      }
      if (type === CONTENT_HANDSHAKE) {
        const plain = this.decryptRecord(type, payload)
        if (plain[0] !== HANDSHAKE_FINISHED) throw new Error(`设备握手收尾消息类型异常：${plain[0]}`)
        const verify = plain.subarray(4, 4 + 12)
        gotFinished = true
        for (let b = 0; b < 12; b++) {
          if (verify[b] !== expectedServer[b]) {
            throw new Error("设备 Finished 校验失败（密钥推导不对）")
          }
        }
      }
    }
    if (!gotCcs || !gotFinished) throw new Error("设备没有完成握手收尾")
  }
}

function sha(hash: "sha256" | "sha384", data: Uint8Array): Uint8Array {
  const h = createHash(hash)
  h.update(toBuffer(data))
  return bytes(h.digest())
}

/** 拼 ClientHello：只带 PSK 套件 + 最小扩展集。 */
function buildClientHello(clientRandom: Uint8Array): Uint8Array {
  const suites: number[] = []
  for (const suite of SUITES) suites.push((suite.id >> 8) & 0xff, suite.id & 0xff)

  const body: number[] = [0x03, 0x03]
  body.push(...clientRandom)
  body.push(0x00) // session_id
  body.push((suites.length >> 8) & 0xff, suites.length & 0xff, ...suites)
  body.push(0x01, 0x00) // 压缩：null

  // renegotiation_info（空）+ extended_master_secret 都不带：实测裸的就能握上
  const extensions: number[] = [0xff, 0x01, 0x00, 0x01, 0x00]
  body.push((extensions.length >> 8) & 0xff, extensions.length & 0xff, ...extensions)

  return concat(new Uint8Array([HANDSHAKE_CLIENT_HELLO, 0, (body.length >> 8) & 0xff, body.length & 0xff]), new Uint8Array(body))
}

/**
 * 与设备的隧道监听做 TLS 1.2 PSK 握手。
 *
 * @param stream 已连通的 TCP 流（10.7.0.1:隧道端口）
 * @param psk    pair-verify 协商出的 preSharedKey
 */
export async function connectTlsPsk(stream: ByteStream, psk: Uint8Array): Promise<TlsPskStream> {
  const reader = new BufferedReader(stream)
  const clientRandom = crypto.getRandomValues(new Uint8Array(32))
  const clientHello = buildClientHello(clientRandom)

  const plainWriter = (type: number, payload: Uint8Array) =>
    stream.write(concat(new Uint8Array([type, 0x03, 0x03]), u16(payload.length), payload))

  await plainWriter(CONTENT_HANDSHAKE, clientHello)

  let transcript = clientHello
  let serverRandom: Uint8Array | null = null
  let suite: Suite | null = null
  let serverHelloDone = false

  // 读到 ServerHelloDone 为止；中间的 ServerKeyExchange 之类只顺着 transcript 累积。
  while (!serverHelloDone) {
    const header = await withTimeout(reader.readExact(5), 20000, "等 ServerHello 超时")
    const type = header[0]
    const length = (header[3] << 8) | header[4]
    const payload = length > 0 ? await withTimeout(reader.readExact(length), 20000, "读握手记录超时") : new Uint8Array(0)

    if (type === CONTENT_ALERT) {
      const description = payload.length >= 2 ? payload[1] : 0
      throw new Error(`设备拒绝握手：Alert ${description}（${ALERT_NAMES[description] ?? "未知"}）`)
    }
    if (type === CONTENT_CHANGE_CIPHER_SPEC) continue
    if (type !== CONTENT_HANDSHAKE) throw new Error(`握手阶段收到意外记录类型 ${type}`)

    let offset = 0
    while (offset + 4 <= payload.length) {
      const kind = payload[offset]
      const messageLength = (payload[offset + 1] << 16) | (payload[offset + 2] << 8) | payload[offset + 3]
      const message = payload.subarray(offset, offset + 4 + messageLength)
      offset += 4 + messageLength

      if (kind === HANDSHAKE_SERVER_HELLO) {
        // 版本(2) + server_random(32) + session_id
        serverRandom = message.subarray(4 + 2, 4 + 2 + 32)
        const sidLength = message[4 + 2 + 32]
        const suiteOffset = 4 + 2 + 32 + 1 + sidLength
        const suiteId = (message[suiteOffset] << 8) | message[suiteOffset + 1]
        suite = SUITES.find((item) => item.id === suiteId) ?? null
        if (!suite) {
          throw new Error(`设备选了不支持的套件 0x${suiteId.toString(16)}`)
        }
      } else if (kind === HANDSHAKE_SERVER_HELLO_DONE) {
        serverHelloDone = true
      }
      transcript = concat(transcript, message)
    }
  }

  if (!serverRandom || !suite) throw new Error("设备没有返回有效的 ServerHello")

  // ClientKeyExchange：身份留空（pymobiledevice3 的 OpenSSL 回调也返回空身份）
  const identity = new Uint8Array(0)
  const clientKeyExchange = concat(
    new Uint8Array([HANDSHAKE_CLIENT_KEY_EXCHANGE, 0, 0, identity.length + 2]),
    u16(identity.length),
    identity,
  )
  await plainWriter(CONTENT_HANDSHAKE, clientKeyExchange)
  transcript = concat(transcript, clientKeyExchange)

  // premaster = uint16(N) ‖ N 个 0 ‖ uint16(N) ‖ PSK
  const premaster = concat(u16(psk.length), new Uint8Array(psk.length), u16(psk.length), psk)
  const masterSecret = prf(suite.hash, premaster, "master secret", concat(clientRandom, serverRandom), 48)

  const keyBlockLength = 2 * (suite.macLength + suite.keyLength + 16)
  const keyBlock = prf(suite.hash, masterSecret, "key expansion", concat(serverRandom, clientRandom), keyBlockLength)

  let offset = 0
  const take = (length: number) => {
    const slice = keyBlock.subarray(offset, offset + length)
    offset += length
    return slice
  }
  const clientMacKey = take(suite.macLength)
  const serverMacKey = take(suite.macLength)
  const clientKey = take(suite.keyLength)
  const serverKey = take(suite.keyLength)
  // 后两个是固定 IV，TLS 1.2 的 CBC 用显式 IV，用不到，照样取走保持偏移正确
  take(16)
  take(16)

  const session = new TlsPskStream(
    reader,
    stream,
    suite,
    clientMacKey,
    serverMacKey,
    clientKey,
    serverKey,
    { suite: suite.id, clientRandom, serverRandom, masterSecret },
    masterSecret,
  )
  session.setTranscript(transcript)
  await session.finishHandshake()
  return session
}
