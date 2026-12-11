# WLOC 虚拟定位（Scripting）

用苹果官方的开发者位置模拟接口（与 Xcode 的 *Simulate Location* 同一套机制）在本机改定位。
界面基于 BlackCCCat 的同名脚本。

**v2.8.0 起不再依赖 Scripting 的 `VPN.localDevVPN`**：该 API 在 Scripting 3.3.0 已被移除。
隧道改由脚本自己用纯 JS 实现，只要求把 `10.7.0.1` 反射回本机（Quantumult X / Loon / Surge 均可）。

---

## 运行要求

| 项 | 要求 |
|---|---|
| 系统 | iOS 27+ |
| Scripting | 3.3.0+（App Store / TestFlight 均可） |
| 开发者模式 | 设置 → 隐私与安全性 → 开发者模式，需打开 |
| 回环 | 代理工具把 `10.7.0.1` 反射回本机（见下） |
| 配对 | 首次使用在脚本内完成一次设备配对（PIN） |

### 代理工具回环

脚本会连 `10.7.0.1` 上的配对服务与隧道端口，需要代理工具把这个地址反射回本机：

- Quantumult X：`[general]` 里 `reflected_routes = 10.7.0.1/32`，**不要**加 `included_routes`，改完重建隧道
- Loon：`include-tun = 10.7.0.1/32` + `reflect`
- Surge：`tun-included-routes = 10.7.0.1/32` + 对 `10.7.0.1` 做 `reflect`

> 纯蜂窝网络下设备的配对服务只绑回环，连不上；请连任意 Wi-Fi（不要求能上网）。

---

## 为什么不用 VPN API 了

Scripting 3.3.0 移除了 `VPN` / `VPN.localDevVPN` / `VPNRSDTunnel`：

```
typeof globalThis.VPN === "undefined"
ScriptingApi 类型里已无 vpn / localDevVPN
```

所以脚本自带一条完整链路（`core/` 下）：

| 文件 | 作用 |
|---|---|
| `tlspsk.ts` | TLS 1.2 PSK 客户端（`0x00af` AES-256-CBC-SHA384），Finished 双向校验 |
| `ipv6tcp.ts` | 最小 TCP over IPv6 协议栈 |
| `jstunnel.ts` | CDTunnel 握手 + IPv6 包分发 + `connect({port})` |
| `vpnshim.ts` | 顶替被删的 `VPN.localDevVPN`，`openRSDTunnel` 转给 JS 隧道 |

握手之后设备推的是**裸 IPv6 包**（40 字节头 + TCP），所以必须自己实现 TCP；
套件是 CBC，而 WebCrypto 不支持 AES-CBC，因此走 `node:crypto` 的 `createCipheriv`。

### 链路

```
代理回环 10.7.0.1
  → RPPairing（pair-verify，纯 JS）
  → createListener 拿隧道端口 + 32 字节 PSK
  → TLS 1.2 PSK（纯 JS）
  → CDTunnel clientHandshakeRequest
  → 隧道内 IPv6/TCP → RSD → dtservicehub
  → DVT LocationSimulation：simulateLocationWithLatitude:longitude:
```

---

## 目录

```
index.tsx            主界面
app_intents.tsx      交互意图（快捷指令 / 控制中心）
intent.tsx           分享入口
live_activity.tsx    实时活动（灵动岛 / 锁屏）
pages/               地图、搜索、设置、配对、诊断等
api/                 检索（本地 MapKit + OSM 兜底）
core/                隧道、配对、RSD、DTX、定位服务
utils/               设置、坐标、日志
```

## 已知限制

- 需要代理回环保持开启；关掉代理就连不上设备。
- 会话保持期间 `Location.requestCurrent` 可能返回 `null`，断开后恢复正常读数。
- 配对记录存在脚本自己的钥匙串作用域里，删脚本会一起删掉，需要重新配对。
