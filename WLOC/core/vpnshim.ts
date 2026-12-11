// 顶替已被移除的 VPN.localDevVPN。
//
// Scripting 3.3.0 不再提供 VPN 命名空间（`typeof VPN === "undefined"`），而 session.ts
// 整套流程是按那个接口写的。与其把上千行逻辑重写一遍，不如在这里补一个同形的实现：
// 状态类接口返回「已生效」的假状态，真正要紧的 openRSDTunnel 转给纯 JS 隧道。
//
// 隧道来源（builtIn / proxyApp）在这个实现下不再有区别：两条路都是
// 「TCP 连对端端口 → TLS 1.2 PSK → CDTunnel」。默认设置里的 builtIn 会自动落到
// 代理工具提供的回环上，这正是现在唯一能用的方式。

import { connectTCP } from "./tcp"
import { JsTunnel } from "./jstunnel"

/** 与原生 VPNLocalDevState 的字段对齐（只保留本项目用到的）。 */
export interface VPNLocalDevState {
  enabled: boolean
  expectedState: number
  vpnStatus: "connected" | "disconnected" | "invalid" | "unknown"
  effectiveStatus: "active" | "inactive" | "unavailable" | "unknown"
  effectiveAddresses: string[]
  problem: string | null
}

/** 连接类型：JS 隧道给的对象就是“读 / 写 / 关”三件套。 */
export interface VPNRSDConnection {
  read(max: number): Promise<Uint8Array | null>
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
}

/** 原生 VPNRSDTunnel 的最小同形接口。 */
export type VPNRSDTunnel = JsTunnel

/** `VPN.getState()` 这种“整条 VPN”的状态，本实现下只是个占位。 */
export interface VPNOverviewState {
  status: "connected" | "disconnected" | "invalid" | "unknown"
  selectedConfigurationName: string | null
  providerBundleId: string | null
  problem?: string | null
}

const STATE: VPNLocalDevState = {
  enabled: true,
  expectedState: 1,
  // 故意不报 connected：代理工具模式下本来就不该由 Scripting 占 VPN 名额，
  // 报 connected 会让 session.ts 打一句「代理可能起不来」的误导性警告。
  vpnStatus: "disconnected",
  effectiveStatus: "active",
  effectiveAddresses: [],
  problem: null,
}

export interface OpenTunnelOptions {
  host: string
  port: number
  preSharedKey: Uint8Array
  timeout?: number
}

export interface LocalDevVPNApi {
  getState(): Promise<VPNLocalDevState>
  setEnabled(enabled: boolean, options?: { expectedState?: number }): Promise<VPNLocalDevState>
  openRSDTunnel(options: OpenTunnelOptions): Promise<VPNRSDTunnel>
  cancelRSDTunnelOpening(): Promise<void>
}

export function createLocalDevVPNShim(): {
  localDevVPN: LocalDevVPNApi
  start: () => Promise<VPNLocalDevState>
  getState: () => Promise<VPNOverviewState>
} {
  const overview: VPNOverviewState = {
    status: "disconnected",
    selectedConfigurationName: null,
    providerBundleId: null,
  }

  return {
    localDevVPN: {
      async getState() {
        return { ...STATE }
      },
      async setEnabled() {
        return { ...STATE }
      },
      async openRSDTunnel(options: OpenTunnelOptions) {
        const stream = await connectTCP(options.host, options.port, options.timeout ?? 8000)
        try {
          return await JsTunnel.open(stream, options.preSharedKey)
        } catch (error) {
          await stream.close().catch(() => undefined)
          throw error
        }
      },
      async cancelRSDTunnelOpening() {
        // 纯 JS 实现没有「挂着的原生打开」，无事可做。
      },
    },
    async start() {
      return { ...STATE }
    },
    async getState() {
      return { ...overview }
    },
  }
}
