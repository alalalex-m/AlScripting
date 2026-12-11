// 极简 TCP over IPv6 —— 只为「通过隧道连设备上的 RSD/DVT 端口」这一件事。
//
// 隧道（CDTunnel）给的是裸 IPv6 包，上面没有内核栈可用，所以自己实现最小 TCP：
//   - 主动连接：SYN → SYN/ACK → ACK
//   - 数据：单段发送 + 等 ACK（RSD/DTX 报文都很小，不需要滑动窗口那套）
//   - 关闭：FIN → ACK
//   - 乱序包放进重组表，按序号拼回去；重复包直接忽略
// 不做：拥塞控制、窗口缩放、SACK、超时重传以外的可靠性优化。

/** 隧道提供的链路：发一整个 IPv6 包 / 收 IPv6 包。 */
export interface PacketLink {
  send(packet: Uint8Array): Promise<void>
  /** 注册收包回调；返回取消函数。 */
  onPacket(listener: (packet: Uint8Array) => void): () => void
}

const PROTO_TCP = 6
const IPV6_HEADER_SIZE = 40
const TCP_HEADER_SIZE = 20

const FIN = 0x01
const SYN = 0x02
const RST = 0x04
const PSH = 0x08
const ACK = 0x10

/** "fd7e:6cc2:58ef::2" → 16 字节。只支持展开形式的 :: 简写，够用。 */
export function parseIpv6(text: string): Uint8Array {
  const out = new Uint8Array(16)
  const [head, tail] = text.split("::")
  const headParts = head ? head.split(":") : []
  const tailParts = tail ? tail.split(":") : []
  if (text.includes("::")) {
    if (headParts.length + tailParts.length > 8) throw new Error(`IPv6 地址非法：${text}`)
    headParts.forEach((part, index) => writeGroup(out, index, part))
    const offset = 8 - tailParts.length
    tailParts.forEach((part, index) => writeGroup(out, offset + index, part))
  } else {
    if (headParts.length !== 8) throw new Error(`IPv6 地址非法：${text}`)
    headParts.forEach((part, index) => writeGroup(out, index, part))
  }
  return out
}

function writeGroup(out: Uint8Array, index: number, part: string): void {
  const value = parseInt(part, 16)
  if (!Number.isFinite(value)) throw new Error(`IPv6 分组非法：${part}`)
  out[index * 2] = (value >> 8) & 0xff
  out[index * 2 + 1] = value & 0xff
}

function u32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff])
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
  )
}

function readU16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

/** IPv6 伪首部 + 负载的一次性补码和。 */
function checksum(src: Uint8Array, dst: Uint8Array, nextHeader: number, payload: Uint8Array): number {
  let sum = 0
  const add = (value: number) => {
    sum += value
    while (sum > 0xffff) sum = (sum & 0xffff) + (sum >> 16)
  }
  for (let i = 0; i < 16; i += 2) add((src[i] << 8) | src[i + 1])
  for (let i = 0; i < 16; i += 2) add((dst[i] << 8) | dst[i + 1])
  add((payload.length >> 16) & 0xffff)
  add(payload.length & 0xffff)
  add(nextHeader)
  for (let i = 0; i + 1 < payload.length; i += 2) add((payload[i] << 8) | payload[i + 1])
  if (payload.length % 2 === 1) add(payload[payload.length - 1] << 8)
  return ~sum & 0xffff
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface PendingAck {
  seq: number
  length: number
  resolve: () => void
  reject: (error: Error) => void
}

/**
 * 一条 TCP 连接。
 *
 * `read/write/close` 与项目的 ByteStream 同形，可以直接喂给 RSD/DTX 层。
 */
export class TcpOverIpv6 {
  private seq: number
  private ackOf = 0
  /** 已收到、还未交给上层的字节。 */
  private receiveBuffer: Uint8Array = new Uint8Array(0)
  /** 乱序段：起始序号 → 数据。 */
  private readonly outOfOrder = new Map<number, Uint8Array>()
  private established = false
  private closed = false
  private pending: PendingAck | null = null
  private unsubscribe: (() => void) | null = null
  private waiters: (() => void)[] = []
  private peerMss = 1200
  private finSent = false

  constructor(
    private readonly link: PacketLink,
    private readonly localAddress: Uint8Array,
    private readonly remoteAddress: Uint8Array,
    private readonly localPort: number,
    private readonly remotePort: number,
  ) {
    this.seq = 1 + Math.floor(Math.random() * 0xfffffff)
  }

  async connect(timeoutMs = 8000): Promise<void> {
    this.unsubscribe = this.link.onPacket((packet) => this.handlePacket(packet))
    await this.sendSegment(SYN, new Uint8Array(0), this.seq)

    const began = Date.now()
    while (!this.established) {
      if (Date.now() - began > timeoutMs) {
        this.unsubscribe?.()
        throw new Error(`TCP 连接 ${this.remotePort} 超时`)
      }
      await delay(100)
      if (!this.established && Date.now() - began > 1000 && Date.now() - began < 1100) {
        // 简单重传一次 SYN
        await this.sendSegment(SYN, new Uint8Array(0), this.seq - 1)
      }
    }
  }

  async read(max: number): Promise<Uint8Array | null> {
    while (this.receiveBuffer.length === 0) {
      if (this.closed) return null
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    const take = Math.min(max, this.receiveBuffer.length)
    const out = this.receiveBuffer.subarray(0, take)
    this.receiveBuffer = this.receiveBuffer.subarray(take)
    return out
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed) throw new Error("TCP 连接已关闭")
    let offset = 0
    while (offset < data.length) {
      const size = Math.min(this.peerMss, data.length - offset)
      const chunk = data.subarray(offset, offset + size)
      const ack = this.waitForAck(this.seq, size)
      await this.sendSegment(PSH | ACK, chunk, this.seq)
      this.seq += size
      await ack
      offset += size
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (!this.finSent) {
      this.finSent = true
      try {
        await this.sendSegment(FIN | ACK, new Uint8Array(0), this.seq)
        this.seq += 1
      } catch {
        // 设备可能已经关了
      }
    }
    this.unsubscribe?.()
    this.wake()
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter()
  }

  private waitForAck(seq: number, length: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.pending = { seq, length, resolve, reject }
      setTimeout(() => {
        if (this.pending && this.pending.seq === seq) {
          this.pending = null
          reject(new Error(`TCP 等 ACK 超时（seq=${seq} len=${length}）`))
        }
      }, 8000)
    })
  }

  private async sendSegment(flags: number, payload: Uint8Array, seq: number, ack: number = this.ackOf): Promise<void> {
    const header = new Uint8Array(TCP_HEADER_SIZE)
    header[0] = (this.localPort >> 8) & 0xff
    header[1] = this.localPort & 0xff
    header[2] = (this.remotePort >> 8) & 0xff
    header[3] = this.remotePort & 0xff
    header.set(u32(seq), 4)
    header.set(u32(ack), 8)
    header[12] = 5 << 4 // data offset = 20 字节
    header[13] = flags
    header[14] = 0xff
    header[15] = 0xff // window
    // 16..17 校验和，18..19 紧急指针，保持 0

    const segment = concat(header, payload)
    const sum = checksum(this.localAddress, this.remoteAddress, PROTO_TCP, segment)
    segment[16] = (sum >> 8) & 0xff
    segment[17] = sum & 0xff

    const ip = new Uint8Array(IPV6_HEADER_SIZE + segment.length)
    ip[0] = 0x60
    ip[4] = (segment.length >> 8) & 0xff
    ip[5] = segment.length & 0xff
    ip[6] = PROTO_TCP
    ip[7] = 64 // hop limit
    ip.set(this.localAddress, 8)
    ip.set(this.remoteAddress, 24)
    ip.set(segment, IPV6_HEADER_SIZE)

    await this.link.send(ip)
  }

  private handlePacket(packet: Uint8Array): void {
    if (packet.length < IPV6_HEADER_SIZE + TCP_HEADER_SIZE) return
    if (packet[0] >> 4 !== 6) return
    if (packet[6] !== PROTO_TCP) return
    const src = packet.subarray(8, 24)
    const dst = packet.subarray(24, 40)
    if (!sameBytes(src, this.remoteAddress) || !sameBytes(dst, this.localAddress)) return

    const payloadLength = readU16(packet, 4)
    const segment = packet.subarray(IPV6_HEADER_SIZE, IPV6_HEADER_SIZE + payloadLength)
    const srcPort = readU16(segment, 0)
    const dstPort = readU16(segment, 2)
    if (srcPort !== this.remotePort || dstPort !== this.localPort) return

    const seq = readU32(segment, 4)
    const ack = readU32(segment, 8)
    const dataOffset = (segment[12] >> 4) * 4
    const flags = segment[13]
    const data = segment.subarray(dataOffset)

    if (flags & RST) {
      this.closed = true
      this.pending?.reject(new Error("设备重置了 TCP 连接（RST）"))
      this.pending = null
      this.wake()
      return
    }

    if (flags & SYN && flags & ACK) {
      this.ackOf = (seq + 1) >>> 0
      this.seq = (ack >>> 0) === 0 ? this.seq + 1 : ack
      // 解析 MSS 选项
      let offset = TCP_HEADER_SIZE
      while (offset < dataOffset) {
        const kind = segment[offset]
        if (kind === 0) break
        if (kind === 1) {
          offset += 1
          continue
        }
        const length = segment[offset + 1]
        if (kind === 2 && length === 4) {
          this.peerMss = readU16(segment, offset + 2)
        }
        offset += length
      }
      this.established = true
      void this.sendSegment(ACK, new Uint8Array(0), this.seq)
      return
    }

    // ACK 处理
    if (flags & ACK) {
      const pending = this.pending
      if (pending && ack >= ((pending.seq + pending.length) >>> 0)) {
        this.pending = null
        pending.resolve()
      }
    }

    // 数据
    if (data.length > 0) {
      this.acceptData(seq, data)
      void this.sendSegment(ACK, new Uint8Array(0), this.seq)
    }

    if (flags & FIN) {
      this.ackOf = (seq + data.length + 1) >>> 0
      void this.sendSegment(FIN | ACK, new Uint8Array(0), this.seq)
      this.closed = true
      this.wake()
    }
  }

  private acceptData(seq: number, data: Uint8Array): void {
    const expected = this.ackOf
    if (seq === expected) {
      this.receiveBuffer = concat(this.receiveBuffer, data)
      this.ackOf = (expected + data.length) >>> 0
      // 把能接上的乱序段也拼进去
      let progressed = true
      while (progressed) {
        progressed = false
        for (const [start, chunk] of this.outOfOrder) {
          if (start === this.ackOf) {
            this.receiveBuffer = concat(this.receiveBuffer, chunk)
            this.ackOf = (start + chunk.length) >>> 0
            this.outOfOrder.delete(start)
            progressed = true
            break
          }
        }
      }
      this.wake()
      return
    }
    // 比期望小的是重复包，丢掉
    if (((seq - expected) >>> 0) < 0x80000000 && seq !== expected) {
      this.outOfOrder.set(seq, data)
    }
  }
}
