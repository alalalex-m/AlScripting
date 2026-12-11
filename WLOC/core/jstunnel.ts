// 用纯 JS 顶掉原来的 VPN.localDevVPN.openRSDTunnel。
//
// 流程（与 pymobiledevice3 的 TCP 隧道一致）：
//   1. 对设备给的隧道端口做 TLS 1.2 PSK 握手（tlspsk.ts）
//   2. 发 CDTunnel 的 clientHandshakeRequest，换回客户端地址 / 服务端地址 / RSD 端口
//   3. 之后这条流里跑的是裸 IPv6 包，交给 ipv6tcp 里的 TCP 栈去连各个服务端口

import type { ByteStream } from "./stream"
import { withTimeout, BufferedReader } from "./stream"
import { connectTlsPsk, type TlsPskStream } from "./tlspsk"
import { parseIpv6, TcpOverIpv6, type PacketLink } from "./ipv6tcp"

const IPV6_HEADER_SIZE = 40
const CDTUNNEL_MAGIC = "CDTunnel"

interface HandshakeResponse {
  clientParameters: { address: string; mtu: number; netmask?: string }
  serverAddress: string
  serverRSDPort: number
}

function cdtunnelPacket(body: Record<string, unknown>): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(body))
  const packet = new Uint8Array(10 + json.length)
  packet.set(new TextEncoder().encode(CDTUNNEL_MAGIC), 0)
  packet[8] = (json.length >> 8) & 0xff
  packet[9] = json.length & 0xff
  packet.set(json, 10)
  return packet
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

/** 一条已经跑通 CDTunnel 握手的隧道。 */
export class JsTunnel {
  private readonly listeners = new Set<(packet: Uint8Array) => void>()
  private pending: Uint8Array = new Uint8Array(0)
  private closed = false
  private pump: Promise<void> | null = null
  private nextLocalPort = 49152 + Math.floor(Math.random() * 1000)

  private constructor(
    private readonly tls: TlsPskStream,
    readonly localAddress: Uint8Array,
    readonly remoteAddress: Uint8Array,
    readonly rsdPort: number,
  ) {}

  /** 与设备建立隧道。`stream` 必须是已连到隧道端口的 TCP 连接。 */
  static async open(stream: ByteStream, psk: Uint8Array): Promise<JsTunnel> {
    const tls = await withTimeout(connectTlsPsk(stream, psk), 25000, "TLS 1.2 PSK 握手超时")
    const reader = new BufferedReader({
      read: (max: number) => tls.read(max),
      write: (data: Uint8Array) => tls.write(data),
      close: () => tls.close(),
    })

    await tls.write(cdtunnelPacket({ type: "clientHandshakeRequest", mtu: 16000 }))
    const header = await withTimeout(reader.readExact(10), 15000, "等 CDTunnel 握手响应超时")
    const magic = new TextDecoder().decode(header.subarray(0, 8))
    if (magic !== CDTUNNEL_MAGIC) throw new Error(`CDTunnel 响应魔数不对：${magic}`)
    const length = (header[8] << 8) | header[9]
    const body = await withTimeout(reader.readExact(length), 15000, "读 CDTunnel 握手响应超时")
    const response = JSON.parse(new TextDecoder().decode(body)) as HandshakeResponse
    if (!response.clientParameters?.address || !response.serverAddress || !response.serverRSDPort) {
      throw new Error(`CDTunnel 握手响应不完整：${JSON.stringify(response).slice(0, 200)}`)
    }

    const tunnel = new JsTunnel(
      tls,
      parseIpv6(response.clientParameters.address),
      parseIpv6(response.serverAddress),
      response.serverRSDPort,
    )
    tunnel.startPump()
    return tunnel
  }

  /** 与原生接口同形：老代码读 rsdPort 的地方不用改。 */
  async getState(): Promise<{ rsdPort: number }> {
    return { rsdPort: this.rsdPort }
  }

  /** 连隧道里的某个服务端口（RSD / DTX）。 */
  async connect(options: { port: number }): Promise<ByteStream> {
    const localPort = this.nextLocalPort++
    if (this.nextLocalPort > 60000) this.nextLocalPort = 49152
    const socket = new TcpOverIpv6(this.link(), this.localAddress, this.remoteAddress, localPort, options.port)
    await socket.connect()
    return socket
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.listeners.clear()
    await this.tls.close().catch(() => undefined)
    if (this.pump) await this.pump.catch(() => undefined)
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  private link(): PacketLink {
    return {
      send: (packet: Uint8Array) => this.tls.write(packet),
      onPacket: (listener) => {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      },
    }
  }

  /** 持续从 TLS 流里切 IPv6 包，分给各条 TCP 连接。 */
  private startPump(): void {
    this.pump = (async () => {
      try {
        while (!this.closed) {
          const chunk = await this.tls.read(65536)
          this.pending = concat(this.pending, chunk)
          let offset = 0
          while (this.pending.length - offset >= IPV6_HEADER_SIZE) {
            const payloadLength = (this.pending[offset + 4] << 8) | this.pending[offset + 5]
            const total = IPV6_HEADER_SIZE + payloadLength
            if (this.pending.length - offset < total) break
            const packet = this.pending.subarray(offset, offset + total)
            offset += total
            for (const listener of this.listeners) {
              try {
                listener(packet)
              } catch {
                // 单条连接解析失败不能拖垮整条隧道
              }
            }
          }
          this.pending = offset > 0 ? this.pending.subarray(offset) : this.pending
        }
      } catch (error) {
        if (!this.closed) {
          // 隧道断了：让读端立刻失败，而不是挂在那儿等
          this.closed = true
          this.listeners.clear()
        }
      }
    })()
  }
}
