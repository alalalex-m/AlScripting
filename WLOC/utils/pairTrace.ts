// 配对过程的落盘轨迹。
//
// 配对是整个脚本里唯一「用户必须在另一个 App 里操作」的环节：广播、切到设置、
// 输 PIN、等设备连回来——中间到底走到哪一步，界面上只剩一行状态，出问题时
// 完全靠猜。
//
// 调试日志（`core/debug.ts`）只活在内存里，脚本一退出就没了；而配对的失败
// 往往是「切出去、回来、发现失败了」，那时现场已经不在。
//
// 所以这里单独写一份到 App Group：脚本环境、桌面端都能读到，用户把路径发过来
// 就能直接看。**只记协议骨架**（步骤号、TLV 类型、错误码、长度），不记 PIN、
// 私钥、共享密钥。

const FILE_NAME = "wloc-pair-trace.log";
/** 单次排查够用；再长就是刷屏，反而看不出哪一段。 */
const MAX_BYTES = 64 * 1024;

function path(): string | null {
  try {
    return `${FileManager.appGroupDocumentsDirectory}/${FILE_NAME}`;
  } catch {
    return null;
  }
}

/** 轨迹文件的绝对路径；用户导出日志时界面上要显示它。 */
export function pairTracePath(): string | null {
  return path();
}

export function clearPairTrace(): void {
  const file = path();
  if (!file) return;
  try {
    if (FileManager.existsSync(file)) FileManager.removeSync(file);
  } catch {
    // 清不掉无所谓，下一次写入照旧。
  }
}

/**
 * 追加一条轨迹。
 *
 * 任何失败都吞掉：配对本身已经够容易失败了，日志写不进去（目录不存在、
 * 磁盘满）不该再抛一个错把真正的原因盖过去。
 */
export function tracePair(event: string, detail?: unknown): void {
  const file = path();
  if (!file) return;
  let text = "";
  if (detail !== undefined) {
    if (typeof detail === "string") text = detail;
    else {
      try {
        text = JSON.stringify(detail);
      } catch {
        text = String(detail);
      }
    }
  }
  const stamp = new Date().toISOString().slice(11, 23);
  const line = `${stamp} ${event}${text ? ` ${text.slice(0, 1200)}` : ""}\n`;
  try {
    if (FileManager.existsSync(file) && FileManager.statSync(file).size > MAX_BYTES) {
      // 超长就重开一份，只留最近这一段。
      FileManager.writeAsStringSync(file, "");
    }
    FileManager.appendTextSync(file, line);
  } catch {
    // 忽略。
  }
}
