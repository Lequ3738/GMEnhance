// gm8-mcp — GameMaker 8.0 IDE 运行控制 MCP 服务器
//
// 纯外部方案（零注入、零新增可执行文件、不需要任何 DLL）：
//   枚举全部 TMainForm 主窗体（支持多开）→ 枚举 Win32 菜单定位"运行"菜单项
//   → PostMessage(WM_COMMAND) 触发 → 轮询进程列表确认新游戏进程出现。
//   WM_COMMAND 在 IDE 主线程走 VCL 的菜单项 Click 分派链，与用户点菜单同一入口
//   （实测该汉化版自绘菜单下同样成立，游戏约 14 秒启动）。
//
// 工程同步（需要部署 GMSave.dll，其 ForceSync 通道见 GMSave 仓库
// project_watcher.cpp）：GM8 编译用的是 IDE 内存里的工程，外部改动必须先经
// GMSave 的合并流重载才会生效，而那条流默认只在 IDE 回到前台后才跑。AI 在
// 后台改完文件后调 sync_project（或 run_game 的前置步骤），向该 IDE 的
// "GMSave.Watcher" 隐藏窗口投递注册消息 GMSave.ForceSync，GMSave 在主线程
// 跳过前台门执行同一条合并流（无人值守安全：检测到会弹窗的状态就拒绝执行、
// 不弹任何 UI），结果写进命名文件映射 Local\GMSave.SyncStatus.<pid> 供本进程
// 轮询读取。零脏 ⇒ local==base ⇒ 冲突不可能，纯 AI 循环保证静默重载。
//
// 静默租约（GMSave.SetQuiet）：MCP 触发的操作一律不在 IDE 里弹模态窗。sync/run/
// save 前向同一 Watcher 窗口投递注册消息 GMSave.SetQuiet（wParam=租约毫秒，0=清除），
// GMSave 在租约期内把原本要弹的提示抑制成记录（结果块尾部的 uiKind/uiSeq），由本
// 进程回报成结构化结果（code 5 + suppressed）。手动操作不授租约，行为不变。
//
// 多实例：游戏进程由 IDE 直接 CreateProcess，父进程即发起运行的 IDE，
// 用 ppid 归因，多 IDE 同时开游戏也不会误报。多个 IDE 在跑时必须用
// instance 参数（序号或工程标题子串）指定目标，否则拒绝执行。
//
// 下拉叶子项由 GM 自绘（MFT_OWNERDRAW，dwItemData 指向内部菜单对象）：文字和
// 图标都是 GM 自己画出来的，Win32 菜单结构里不存文本，GetMenuStringW 返回空
// （界面上看得到文字与此不矛盾），但命令 ID 与置灰状态可读。"运行"子菜单固定
// 两项，位置 0=运行、1=调试运行。顶层菜单栏项是普通 STRING 项，文本可读。
//
// 两种用法：
//   node server.mjs status|sync|run|debug|stop|save [--instance 序号|标题] [--timeout 毫秒] [--prefile 相对路径=内容|--no-prefile]
//   node server.mjs                                      MCP stdio 模式（默认）
//
// MCP 模式下 stdout 是协议通道，任何诊断输出只允许走 stderr。

import process from 'node:process';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import koffi from 'koffi';
import { unpackGmsprFile, packGmsprDir } from './gmspr_codec.mjs';

// ---------- Win32 绑定（user32 / kernel32） ----------

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const advapi32 = koffi.load('advapi32.dll');

// HKCU\Software\Game Maker\Version 8\Preferences\Directory = GM8 安装根目录
const RegGetValueW = advapi32.func('__stdcall', 'RegGetValueW', 'int32',
  ['uintptr', 'str16', 'str16', 'uint32', 'void *', koffi.out(koffi.pointer('uint16')), koffi.pointer('uint32')]);
const HKEY_CURRENT_USER = 0x80000001;
const RRF_RT_REG_SZ = 0x2;

const FindWindowW = user32.func('__stdcall', 'FindWindowW', 'void *', ['str16', 'str16']);
const FindWindowExW = user32.func('__stdcall', 'FindWindowExW', 'void *', ['void *', 'void *', 'str16', 'str16']);
const IsWindow = user32.func('__stdcall', 'IsWindow', 'int', ['void *']);
const GetWindowTextW = user32.func('__stdcall', 'GetWindowTextW', 'int', ['void *', koffi.out(koffi.pointer('uint16')), 'int']);
const SendMessageW = user32.func('__stdcall', 'SendMessageW', 'intptr', ['void *', 'uint32', 'uintptr', 'void *']);
const GetWindowThreadProcessId = user32.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['void *', koffi.out(koffi.pointer('uint32'))]);
const GetMenu = user32.func('__stdcall', 'GetMenu', 'void *', ['void *']);
const GetMenuItemCount = user32.func('__stdcall', 'GetMenuItemCount', 'int', ['void *']);
const GetSubMenu = user32.func('__stdcall', 'GetSubMenu', 'void *', ['void *', 'int']);
const GetMenuItemID = user32.func('__stdcall', 'GetMenuItemID', 'uint32', ['void *', 'int']);
const GetMenuState = user32.func('__stdcall', 'GetMenuState', 'uint32', ['void *', 'uint32', 'uint32']);
const GetMenuStringW = user32.func('__stdcall', 'GetMenuStringW', 'int', ['void *', 'uint32', koffi.out(koffi.pointer('uint16')), 'int', 'uint32']);
const PostMessageW = user32.func('__stdcall', 'PostMessageW', 'int', ['void *', 'uint32', 'uint32', 'void *']);
const RegisterWindowMessageW = user32.func('__stdcall', 'RegisterWindowMessageW', 'uint32', ['str16']);
const IsWindowVisible = user32.func('__stdcall', 'IsWindowVisible', 'int', ['void *']);
const GetClassNameW = user32.func('__stdcall', 'GetClassNameW', 'int', ['void *', koffi.out(koffi.pointer('uint16')), 'int']);
const GetWindowRect = user32.func('__stdcall', 'GetWindowRect', 'int', ['void *', koffi.out(koffi.pointer('int32', 4))]);

const OpenFileMappingW = kernel32.func('__stdcall', 'OpenFileMappingW', 'void *', ['uint32', 'int', 'str16']);
const MapViewOfFile = kernel32.func('__stdcall', 'MapViewOfFile', 'void *', ['void *', 'uint32', 'uint32', 'uint32', 'uintptr']);
const UnmapViewOfFile = kernel32.func('__stdcall', 'UnmapViewOfFile', 'int', ['void *']);
const TerminateProcess = kernel32.func('__stdcall', 'TerminateProcess', 'int', ['void *', 'uint32']);
const WaitForSingleObject = kernel32.func('__stdcall', 'WaitForSingleObject', 'uint32', ['void *', 'uint32']);
const ReadProcessMemory = kernel32.func('__stdcall', 'ReadProcessMemory', 'int',
  ['void *', 'uintptr', koffi.out(koffi.pointer('uint8')), 'uintptr', koffi.out(koffi.pointer('uintptr'))]);

// MODULEENTRY32W 必须在引用它的 func 绑定之前声明（koffi 按名字串即时解析）。
// 本进程是 x64，指针字段按 8 字节布局；API 会正确回填 32 位目标进程的模块基址。
const MODULEENTRY32W = koffi.struct('MODULEENTRY32W', {
  dwSize: 'uint32',
  th32ModuleID: 'uint32',
  th32ProcessID: 'uint32',
  GlblcntUsage: 'uint32',
  ProccntUsage: 'uint32',
  modBaseAddr: 'uintptr',
  modBaseSize: 'uint32',
  hModule: 'uintptr',
  szModule: koffi.array('uint16', 256),
  szExePath: koffi.array('uint16', 260),
});
const CreateToolhelp32Snapshot = kernel32.func('__stdcall', 'CreateToolhelp32Snapshot', 'void *', ['uint32', 'uint32']);
const Module32FirstW = kernel32.func('__stdcall', 'Module32FirstW', 'int',
  ['void *', koffi.inout(koffi.pointer(MODULEENTRY32W))]);
const OpenProcess = kernel32.func('__stdcall', 'OpenProcess', 'void *', ['uint32', 'int', 'uint32']);
const QueryFullProcessImageNameW = kernel32.func('__stdcall', 'QueryFullProcessImageNameW', 'int', ['void *', 'uint32', koffi.out(koffi.pointer('uint16')), koffi.pointer('uint32')]);
const CloseHandle = kernel32.func('__stdcall', 'CloseHandle', 'int', ['void *']);

// pcPriClassBase 在 Win 头文件里是 4 字节 LONG；写成 8 字节 intptr 会让
// koffi 布局出 576 字节而 API 校验 dwSize==568 直接拒绝，Process32FirstW
// 返回 FALSE 且枚举恒空。dwSize 要先填、其余字段由 API 回填，参数取 inout。
const PROCESSENTRY32W = koffi.struct('PROCESSENTRY32W', {
  dwSize: 'uint32',
  cntUsage: 'uint32',
  th32ProcessID: 'uint32',
  th32DefaultHeapID: 'uintptr',
  th32ModuleID: 'uint32',
  cntThreads: 'uint32',
  th32ParentProcessID: 'uint32',
  pcPriClassBase: 'int32',
  dwFlags: 'uint32',
  szExeFile: koffi.array('uint16', 260),
});
const Process32FirstW = kernel32.func('__stdcall', 'Process32FirstW', 'int', ['void *', koffi.inout(koffi.pointer(PROCESSENTRY32W))]);
const Process32NextW = kernel32.func('__stdcall', 'Process32NextW', 'int', ['void *', koffi.inout(koffi.pointer(PROCESSENTRY32W))]);

// GMSave 结果块（28 字节，布局见 GMSave project_watcher.cpp）。
// 前 16 字节是旧协议：reqId 由 GMSave 最后写入，作为"本次请求已完成"的提交标记。
// 尾部 caps/uiKind/uiSeq 是静默租约的扩展位；旧版 GMSave 的映射对象只有 16 字节，
// 但映射按页对齐，读到的尾部是零，caps=0 即"不支持静默"——无需按尺寸探测。
const GM_SYNC_BLOCK = koffi.struct('GM_SYNC_BLOCK', {
  magic: 'uint32',
  reqId: 'uint32',
  status: 'uint32',
  detail: 'uint32',
  caps: 'uint32',
  uiKind: 'uint32',
  uiSeq: 'uint32',
});
const GM_SYNC_MAGIC = 0x47534d31; // 'GMS1'
const GM_SYNC_BLOCK_SIZE = 28;
const GM_SYNC_CAP_QUIET = 0x1; // caps bit0 = 支持 SetQuiet 租约
const GM_SYNC_CAP_LOAD_REPORT = 0x2; // caps bit1 = 存在 LoadReport 映射
const FILE_MAP_READ = 0x4;

// GMSave 载入报告块（16408 字节 = 24 字节头 + 16 KiB UTF-8 正文）。
// 布局见 GMSave project_watcher.cpp 的 GmLoadReportBlock：正文一行一条
// "warn=<文本>" / "error=<文本>"，seq 最后写（提交标记，撕裂读靠重读规避）。
// 每次 .gm80 载入结束都会写一份（成功也写，否则警告没处报）；打开原生
// 工程时清零。
const GM_LOAD_REPORT = koffi.struct('GM_LOAD_REPORT', {
  magic: 'uint32',
  seq: 'uint32',
  flags: 'uint32',
  warnCount: 'uint32',
  errorCount: 'uint32',
  textLen: 'uint32',
  text: koffi.array('char', 16384),
});
const GM_LOAD_REPORT_MAGIC = 0x474d4c31; // 'GML1'
const GM_LOAD_REPORT_SIZE = 16408;
const GM_LOAD_REPORT_FAILED = 0x1; // bit0：这次载入失败了
const GM_LOAD_REPORT_BLOCKED = 0x2; // bit1：预检拒绝，没有发起载入
// 同一字符串系统级注册出同一消息 id；GMSave 侧在创建隐藏窗口时注册同名消息。
const MSG_FORCE_SYNC = RegisterWindowMessageW('GMSave.ForceSync');
const MSG_SET_QUIET = RegisterWindowMessageW('GMSave.SetQuiet');

// 被抑制的 UI 种类（GMSave 写进结果块 uiKind 的值）→ 回报用短名
const UI_KIND = {
  1: 'save-disk-differs',
  2: 'save-failed',
  3: 'load-diagnostics',
  4: 'load-fatal',
  5: 'merge-editor-gate',
};

// ---------- 小工具 ----------

const MF_BYPOSITION = 0x400;
const MF_GRAYED_OR_DISABLED = 0x3;
const MF_SEPARATOR = 0x800;
const WM_COMMAND = 0x111;
const WM_CLOSE = 0x10;
const WM_GETTEXT = 0x000D;
const WM_GETTEXTLENGTH = 0x000E;
const TH32CS_SNAPPROCESS = 0x2;
const TH32CS_SNAPMODULE = 0x8;
const TH32CS_SNAPMODULE32 = 0x10; // 64 位进程枚举 32 位（WOW64）目标模块必需
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_VM_READ = 0x10;
const PROCESS_SYNCHRONIZE = 0x100000;
const PROCESS_TERMINATE = 0x1;
const WAIT_OBJECT_0 = 0;

// GM8 IDE 全局 GM80_ProjectPath（char*，GBK 编码的当前工程文件路径）。
// 地址见 gm80_addresses.h：RVA 相对模块基址，绝对地址 = base + 0x1EA27C。
const GM_PROJECT_PATH_RVA = 0x1ea27c;
const GM_PATH_MAX = 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** uint16 数组字段 → 截断到 NUL 的 JS 字符串 */
function u16ArrayToStr(arr) {
  let end = arr.indexOf(0);
  if (end < 0) end = arr.length;
  return String.fromCharCode(...arr.slice(0, end));
}

/** 读取菜单项文本；顶层菜单栏项可读，下拉叶子项自绘、Win32 层不存文本返回空 */
function menuText(hmenu, pos) {
  const buf = Buffer.alloc(512);
  const n = GetMenuStringW(hmenu, pos, buf, 256, MF_BYPOSITION);
  if (n <= 0) return '';
  return buf.toString('utf16le', 0, n * 2);
}

const stripAmp = (s) => s.replaceAll('&', '');

function windowTitle(hwnd) {
  const buf = Buffer.alloc(512);
  const n = GetWindowTextW(hwnd, buf, 256);
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
}

// GetWindowText 跨进程不发消息、只拷窗口结构缓存的标题，经 EM 系消息填充内容的
// EDIT 类控件（如错误框的 TMemo）读出来恒为空；须向目标窗口发 WM_GETTEXT 取真实文本。
// SendMessage 同步等目标线程回复，仅用于弹窗探测这类目标线程必然存活泵消息的场景。
function windowText(hwnd) {
  const len = Number(SendMessageW(hwnd, WM_GETTEXTLENGTH, 0, null));
  if (len > 0) {
    const buf = Buffer.alloc((len + 1) * 2);
    const n = Math.min(Number(SendMessageW(hwnd, WM_GETTEXT, len + 1, buf)), len);
    if (n > 0) return buf.toString('utf16le', 0, n * 2);
  }
  return windowTitle(hwnd);
}

function windowClassName(hwnd) {
  const buf = Buffer.alloc(512);
  const n = GetClassNameW(hwnd, buf, 256);
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : '';
}

/** [left, top, right, bottom]；失败返回 null */
function windowRect(hwnd) {
  const r = Buffer.alloc(16);
  if (!GetWindowRect(hwnd, r)) return null;
  return [r.readInt32LE(0), r.readInt32LE(4), r.readInt32LE(8), r.readInt32LE(12)];
}

function windowPid(hwnd) {
  const buf = Buffer.alloc(4);
  GetWindowThreadProcessId(hwnd, buf);
  return buf.readUInt32LE(0);
}

/** 进程完整路径；拿不到（权限/已退出）返回 null */
function processImagePath(pid) {
  const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return null;
  try {
    const buf = Buffer.alloc(2048);
    const len = Buffer.alloc(4);
    len.writeUInt32LE(1024);
    if (!QueryFullProcessImageNameW(h, 0, buf, len)) return null;
    return buf.toString('utf16le', 0, len.readUInt32LE(0) * 2);
  } finally {
    CloseHandle(h);
  }
}

// ---------- 核心：窗口 / 菜单 ----------

/**
 * 全部 GM8 IDE 主窗体（Delphi VCL 窗口类名即窗体类名），支持多开。
 * 返回按窗口枚举序的数组，序号（1 基）即 instance 序号。
 */
export function findIdeWindows() {
  const out = [];
  for (let hwnd = FindWindowExW(null, null, 'TMainForm', null); hwnd; hwnd = FindWindowExW(null, hwnd, 'TMainForm', null)) {
    out.push({ hwnd, pid: windowPid(hwnd), title: windowTitle(hwnd) });
  }
  return out;
}

/**
 * 枚举"运行"顶层菜单的叶子项。
 * 顶层菜单按 运行/Run 模糊匹配（顶层菜单栏项是普通 STRING 项，Caption 可读）；
 * 叶子项在 Win32 层不存文本（自绘，文字由 GM 绘制），命令 ID 与置灰状态始终可读。
 */
export function inspectMenus(hwnd) {
  const hmenu = GetMenu(hwnd);
  if (!hmenu) return { ok: false, reason: '主窗口没有菜单栏' };
  const topCount = GetMenuItemCount(hmenu);
  for (let i = 0; i < topCount; i++) {
    const top = stripAmp(menuText(hmenu, i));
    if (!top.includes('运行') && !/^run/i.test(top)) continue;
    const hsub = GetSubMenu(hmenu, i);
    const items = [];
    const count = GetMenuItemCount(hsub);
    for (let j = 0; j < count; j++) {
      const id = GetMenuItemID(hsub, j);
      const state = GetMenuState(hsub, j, MF_BYPOSITION);
      if (id === 0xffffffff || (state & MF_SEPARATOR)) continue;
      items.push({
        index: j,
        id,
        text: stripAmp(menuText(hsub, j)),
        grayed: (state & MF_GRAYED_OR_DISABLED) !== 0,
      });
    }
    return { ok: true, top_caption: top, items };
  }
  const tops = [];
  for (let i = 0; i < topCount; i++) tops.push(stripAmp(menuText(hmenu, i)));
  return { ok: false, reason: '没找到"运行"顶层菜单', top_menus: tops };
}

/**
 * 从"运行"子菜单叶子项里挑出 运行 / 调试运行 两项。
 * 叶子项在 Win32 层无文本（自绘）：固定两项时按位置 0=运行、1=调试运行；
 * 个别版本若真存有文本则按文本匹配，位置顺序兜底。
 */
export function pickRunDebug(items) {
  if (items.length < 2) return null;
  if (items.every((it) => !it.text)) {
    return { run: items[0], debug: items[1] };
  }
  const run = items.find((it) => /^(正常运行|运行游戏|run( normally)?|run the game)$/i.test(it.text)) ?? items.find((it) => !/调试|debug/i.test(it.text) && /运行|run/i.test(it.text));
  const dbg = items.find((it) => /调试|debug/i.test(it.text));
  if (!run || !dbg) return null;
  return { run, debug: dbg };
}

// ---------- 核心：游戏进程 ----------

/**
 * 正在运行的 GM8 游戏进程。GM8 运行把游戏构建到 %TEMP% 的 gm_ttt* 临时
 * 目录再启动，用路径特征识别，不依赖临时 exe 的具体文件名；
 * ppid（父进程）即发起运行的 IDE 进程，用于多实例归因。
 */
export function gamesRunning() {
  const out = [];
  const snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!snap) return out;
  try {
    const entry = { dwSize: koffi.sizeof(PROCESSENTRY32W) };
    for (let ok = Process32FirstW(snap, entry); ok; ok = Process32NextW(snap, entry)) {
      const name = u16ArrayToStr(entry.szExeFile);
      if (!name.toLowerCase().endsWith('.exe')) continue;
      const pid = entry.th32ProcessID;
      const path = processImagePath(pid);
      if (path && /\\gm_ttt[^\\]*\\/i.test(path)) {
        out.push({ pid, ppid: entry.th32ParentProcessID, name, path });
      }
    }
  } finally {
    CloseHandle(snap);
  }
  return out;
}

// ---------- 核心：实例消歧 ----------

/**
 * 读取指定 IDE 实例（及其启动的游戏进程）下的指定类名顶层可见弹窗，并枚举其全部
 * 子控件（类名/文本/矩形/可见性）。默认覆盖三类弹窗：TErrorForm = IDE 编译错误/
 * 游戏运行时代码错误框（正文在 TMemo 里，经 WM_GETTEXT 全文抓取）；
 * TMessageForm = Delphi 消息框（资源错误等，正文画在窗体 Canvas 上不落子控件——
 * 只能抓到标题与按钮，正文需配截图）；
 * #32770 = Windows 标准对话框（保存冲突三选框等）。只读，不点任何按钮。
 */
const DEFAULT_DIALOG_CLASSES = 'TErrorForm,TMessageForm,#32770';

export function readDialogs(instance, className) {
  const classes = String(className || DEFAULT_DIALOG_CLASSES)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const wins = findIdeWindows();
  if (!wins.length) {
    return { ok: false, code: 1, reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' };
  }
  const r = resolveInstance(wins, instance);
  if (r.error) {
    return { ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) };
  }
  const ide = r.target;
  const idx = wins.indexOf(ide);
  const pids = new Set([ide.pid, ...gamesRunning().filter((g) => g.ppid === ide.pid).map((g) => g.pid)]);
  const forms = [];
  const seen = new Set();
  for (const cls of classes) {
    for (let h = FindWindowExW(null, null, cls, null); h; h = FindWindowExW(null, h, cls, null)) {
      const key = String(koffi.address(h));
      const pid = windowPid(h);
      if (seen.has(key) || !pids.has(pid) || !IsWindowVisible(h)) continue;
      seen.add(key);
      const controls = [];
      for (let c = FindWindowExW(h, null, null, null); c; c = FindWindowExW(h, c, null, null)) {
        controls.push({
          class: windowClassName(c),
          text: windowText(c),
          rect: windowRect(c),
          visible: !!IsWindowVisible(c),
        });
      }
      forms.push({
        pid,
        hwnd: key,
        class: cls,
        title: windowTitle(h),
        rect: windowRect(h),
        controls,
      });
    }
  }
  const headline = forms.length
    ? `找到 ${forms.length} 个弹窗（IDE #${idx + 1} pid ${ide.pid}）`
    : `未发现弹窗（IDE #${idx + 1} pid ${ide.pid}）`;
  return { ok: true, headline, instance: briefInstance(ide, idx), class_name: classes.join(','), count: forms.length, forms };
}

/**
 * 把 instance 选择器（1 基序号，或标题子串，大小写不敏感）解析到实例。
 * 单实例时无条件命中；多实例未指定或歧义时返回 error，附带实例清单。
 */
export function resolveInstance(list, sel) {
  if (list.length === 1) return { target: list[0] };
  if (sel == null || sel === '') {
    return {
      error: 'multiple',
      reason: `检测到 ${list.length} 个 IDE 实例，目标不唯一；instance 可用序号或工程标题子串指定`,
    };
  }
  if (typeof sel === 'number' || /^\d+$/.test(String(sel))) {
    const idx = Number(sel);
    if (idx >= 1 && idx <= list.length) return { target: list[idx - 1] };
    return { error: 'notfound', reason: `instance 序号 ${idx} 超出范围（1-${list.length}）` };
  }
  const s = String(sel).toLowerCase();
  const hits = list.filter((x) => x.title.toLowerCase().includes(s));
  if (hits.length === 1) return { target: hits[0] };
  if (hits.length === 0) return { error: 'notfound', reason: `没有标题包含"${sel}"的 IDE 实例` };
  return { error: 'multiple', reason: `"${sel}"匹配到 ${hits.length} 个 IDE 实例，更长的标题子串或序号可以消歧` };
}

const briefInstance = (x, i) => ({ index: i + 1, pid: x.pid, title: x.title });

// ---------- 核心：GMSave 工程同步（ForceSync） ----------

// 状态码与 GMSave project_watcher.cpp 的 force_sync_report 一一对应
const SYNC_STATUS = {
  1: 'reloaded', // 合并流已跑完，工程已从磁盘重载
  2: 'nothing-to-do', // 磁盘与 base 快照一致，无需重载（可靠语义，可直接当"已同步"）
  3: 'deferred', // 顺延重试（见 detail）
  4: 'needs-manual', // 拒绝执行：需要人工在 IDE 里处理，未弹任何窗
  5: 'not-watching', // 没有受监视的 .gm80 工程（未打开或工程已切换）
  6: 'failed', // 合并流已运行但未重载：磁盘改动可能未生效——既不是"已同步"
  //   也不是可稍后重试的顺延，勿盲目重试，先排查再重试（见 detail 与 GMSave 日志）
};
// 状态码中文名（sync_project 等人读文本行用；status_name 保持英文协议名不变）
const SYNC_STATUS_ZH = {
  1: '已从磁盘重载',
  2: '磁盘与快照一致，无需重载',
  3: '顺延：当前不能重载，稍后重试可能成功',
  4: '需人工处理：已拒绝执行，未弹窗',
  5: '没有受监视的 .gm80 工程',
  6: '合并流失败，工程未重载：磁盘改动可能未生效，重试不会自愈',
};
const SYNC_DETAIL = {
  '3:1': 'GMSave 合并流程正在运行',
  '3:2': 'IDE 有非编辑器的模态对话框（消息框/文件对话框等）',
  '3:3': '独立的代码编辑窗口开着（重载会损坏它）',
  '3:4': '有资源编辑窗处于模态状态',
  '4:2': 'IDE 存在未保存的修改（标题栏 * ）——合并流的确认弹窗需要人回答',
  // GM8 Delphi MM 池锁卡死（GMSave mm_audit）：重载会卡进 GM 自己的 CAS 自旋，
  // 永久未响应——GMSave 主动拒绝。恢复：重启 IDE；或外部解锁后重试
  // （池表锁字节的排障工具已从本仓库移除，现场记录见 %TEMP%\GMSave_MMBroken.txt）
  '4:3': 'IDE 内存管理器卡死（内部堆锁未释放），重载会永久未响应，已拒绝；重启 IDE 才能恢复',
  '6:1': '合并基线缺失：GMSave 已就地重建基线并跳过本轮，本次外部改动未应用——' +
    '把改动重做一笔后再同步即可正常合并',
  '6:2': '合并已应用，但重载时工程载入失败：IDE 内存处于半初始化状态，' +
    '磁盘改动未生效。读 loadReport.errors 定位问题、改好磁盘后重试同步',
  '6:3': '合并已应用，但重载被预检拒绝：磁盘上的工程仍处于无法载入的状态，' +
    'IDE 没有被改动。读 loadReport.errors 定位问题、改好磁盘后重试同步',
};

/**
 * 该 IDE 进程的 GMSave.Watcher 隐藏窗口（无则未部署/未载入 GMSave）。
 *
 * GMSave 把窗口建成 HWND_MESSAGE 的子窗口（CreateWindowExW(..., HWND_MESSAGE,
 * ...)），这类窗口不在桌面顶层链上，FindWindowExW(null, ...) 看不到它们。
 * 实测：先启动的 IDE 的窗口有时能通过顶层枚举碰到，后启动的必然漏掉，于是
 * status 会报 no-watcher、sync 直接判"未部署"。两条链都要枚举。
 */
export function findWatcherWindows() {
  const out = [];
  const seen = new Set();
  // HWND_MESSAGE == (HWND)-3：消息专用窗口的父窗口。
  for (const parent of [null, -3]) {
    for (
      let hwnd = FindWindowExW(parent, null, 'GMSave.Watcher', null);
      hwnd;
      hwnd = FindWindowExW(parent, hwnd, 'GMSave.Watcher', null)
    ) {
      if (seen.has(hwnd)) continue;
      seen.add(hwnd);
      out.push({ hwnd, pid: windowPid(hwnd) });
    }
  }
  return out;
}

// 跨进程唯一请求 id：不同 MCP 进程（CLI + 常驻 server）可能同时轮询同一映射，
// 用 pid 混淆起始值，之后各自单调递增。
let syncSeq = ((process.pid ^ Date.now()) & 0x7fffffff) | 1;

/**
 * 打开该 IDE 的同步结果映射并映射视图。
 * 一律按 28 字节映射：旧版 GMSave 的映射对象只有 16 字节，但 Windows 按页
 * 粒度映射整个视图，请求 28 字节同样成功，尾部读到的是零（离页内，不会 AV）。
 * 因此不需要"按尺寸回退"的探测——旧版的 caps 读到 0，正好就是"不支持静默"。
 * 返回 { hmap, view }；通道不存在/映射失败返回 null（句柄已清）。
 */
function openSyncView(pid) {
  const hmap = OpenFileMappingW(FILE_MAP_READ, 0, `Local\\GMSave.SyncStatus.${pid}`);
  if (!hmap) return null;
  const view = MapViewOfFile(hmap, FILE_MAP_READ, 0, 0, GM_SYNC_BLOCK_SIZE);
  if (view) return { hmap, view };
  CloseHandle(hmap);
  return null;
}

function closeSyncView(s) {
  if (!s) return;
  if (s.view) UnmapViewOfFile(s.view);
  CloseHandle(s.hmap);
}

function decodeSyncBlock(s) {
  return koffi.decode(s.view, GM_SYNC_BLOCK);
}

/**
 * 给目标 IDE 授予/清除静默租约（wParam=租约毫秒数，0=立即清除）。
 * 租约期内 GMSave 把原本要弹的模态提示抑制成记录（经 uiKind/uiSeq 回报），
 * 让 MCP 通道的结构化结果取代需要人回答的窗口。
 * 失败静默返回 false（消息 id 为 0 / 找不到 Watcher 窗口 / PostMessage 失败）：
 * 老构建没有此能力，调用方照常继续。
 */
export function setQuiet(pid, leaseMs) {
  if (!MSG_SET_QUIET) return false;
  const watcher = findWatcherWindows().find((w) => w.pid === pid);
  if (!watcher) return false;
  const ms = Math.max(0, Math.floor(Number(leaseMs) || 0));
  return !!PostMessageW(watcher.hwnd, MSG_SET_QUIET, ms, null);
}

/**
 * 只读探测静默状态：{ caps, uiKind, uiSeq }；通道不存在或 magic 不符返回 null。
 * caps bit0 置位表示对端支持 SetQuiet 租约；旧版 GMSave（16 字节映射）三项恒为 0。
 */
export function readQuietState(pid) {
  const s = openSyncView(pid);
  if (!s) return null;
  try {
    const blk = decodeSyncBlock(s);
    if (blk.magic !== GM_SYNC_MAGIC) return null;
    return { caps: blk.caps, uiKind: blk.uiKind, uiSeq: blk.uiSeq };
  } finally {
    closeSyncView(s);
  }
}

/** 打开该 IDE 的载入报告映射并映射视图；通道不存在返回 null（句柄已清） */
function openLoadReportView(pid) {
  const hmap = OpenFileMappingW(
    FILE_MAP_READ, 0, `Local\\GMSave.LoadReport.${pid}`);
  if (!hmap) return null;
  const view = MapViewOfFile(hmap, FILE_MAP_READ, 0, 0, GM_LOAD_REPORT_SIZE);
  if (view) return { hmap, view };
  CloseHandle(hmap);
  return null;
}

/**
 * 读该 IDE 最近一次 .gm80 载入的报告。
 * 返回 { ok, failed, blocked, warnings, errors } 或 null（通道不存在：
 * GMSave 过旧 / 没载入过 .gm80 工程 / 已打开原生工程被清零）。
 *
 * seq 是提交标记：GMSave 先写正文再写 seq，因此连读两次 seq 一致才认为
 * 读到的是完整一帧，否则重读。
 */
export function readLoadReport(pid) {
  const s = openLoadReportView(pid);
  if (!s) return null;
  try {
    let blk = null;
    for (let i = 0; i < 3; i++) {
      const a = koffi.decode(s.view, GM_LOAD_REPORT);
      if (a.magic !== GM_LOAD_REPORT_MAGIC) return null;
      const b = koffi.decode(s.view, GM_LOAD_REPORT);
      if (a.seq === b.seq) {
        blk = a;
        break;
      }
      blk = b;
    }
    if (!blk) return null;
    // koffi 把 char[] 解码成 JS 字符串（按 NUL 截断）。GMSave 写正文前会把
    // 整个 text[] 清零，所以这里拿到的就是完整的 UTF-8 正文；再用 textLen
    // 裁一次，防止正文里藏着 NUL 时读到尾部残留。
    const len = Math.max(0, Math.min(blk.textLen, 16383));
    const body = blk.text.slice(0, len);
    const warnings = [];
    const errors = [];
    for (const line of body.split('\n')) {
      if (line.startsWith('warn=')) warnings.push(line.slice(5));
      else if (line.startsWith('error=')) errors.push(line.slice(6));
    }
    return {
      ok: (blk.flags & GM_LOAD_REPORT_FAILED) === 0,
      failed: (blk.flags & GM_LOAD_REPORT_FAILED) !== 0,
      blocked: (blk.flags & GM_LOAD_REPORT_BLOCKED) !== 0,
      warnings,
      errors,
    };
  } finally {
    closeSyncView(s);
  }
}

/**
 * 载入失败/被拦时的统一闸门：save/run 在拿到这样一份报告时必须拒绝。
 * 半初始化的 IDE 内存写回磁盘会毁工程（保存末尾还有陈旧资源清理会删文件）。
 * 返回 null 表示可以继续，否则返回要回给调用方的错误对象。
 */
export function loadReportGate(report, action) {
  if (!report) return null;
  if (!report.failed && !report.blocked) return null;
  return {
    ok: false,
    code: 8,
    reason: report.blocked
      ? `工程当前无法载入（重载预检拒绝），${action}已拒绝：先按 loadReport.errors 修好磁盘，再调 sync_project`
      : `上次工程载入失败，IDE 内存处于半初始化状态，${action}已拒绝：先按 loadReport.errors 修好磁盘，再调 sync_project 重新载入`,
    loadReport: report,
  };
}

/**
 * 让指定 IDE 进程里的 GMSave 立即执行一次外部改动合并/重载（跳过前台门）。
 * 投递前先授予静默租约，覆盖本轮合并流可能遇到的提示；再投递注册消息
 * GMSave.ForceSync（wParam=请求 id），轮询命名文件映射直到 reqId 匹配。
 * 返回对象三态：
 *   supported=false  通道不存在（GMSave 旧于 ForceSync / 未载入 / 无窗口）
 *   timeout          已投递但等不到结果（IDE 主线程被长时间占用）
 *   其余             { status, status_name, detail, detail_text }
 */
export async function syncProject(pid, timeoutMs = 20000) {
  // .gmk/.gm6/.gmd 原生二进制工程：GMSave 只认 .gm80 文本工程目录，同步对它们
  // 没有意义（也无法以文本方式外部编辑）——无论 GMSave 是否部署都直接给出明确
  // 的"不适用"答案，不打扰 GMSave。
  const proj = projectInfo(pid);
  if (proj.path && proj.format === 'native') {
    return {
      supported: true,
      applicable: false,
      status: 5, // 沿用 GMSave not-watching 语义位
      status_name: 'gmk-unsupported',
      detail: 0,
      detail_text:
        `当前工程是 GM8 原生二进制格式（${proj.path.slice(proj.path.lastIndexOf('.') + 1)}）：` +
        'GMSave 的外部改动监视/重载不适用，工程也无法以文本方式在磁盘上编辑；' +
        '运行将直接使用 IDE 内存中的工程',
      project_path: proj.path,
    };
  }
  if (!MSG_FORCE_SYNC) {
    return { supported: false, reason: 'RegisterWindowMessageW 失败', project_path: proj.path };
  }
  const watcher = findWatcherWindows().find((w) => w.pid === pid);
  if (!watcher) {
    return {
      supported: false,
      reason: '该 IDE 进程没有 GMSave.Watcher 窗口（GMSave.dll 未部署或未加载）',
    };
  }
  const s = openSyncView(pid);
  if (!s) {
    return {
      supported: false,
      reason: '打不开 GMSave 同步通道：GMSave.dll 旧于 ForceSync 版本',
    };
  }
  try {
    const head = decodeSyncBlock(s);
    if (head.magic !== GM_SYNC_MAGIC) {
      return { supported: false, reason: `同步通道 magic 不符（${head.magic}）` };
    }
    // 合并流可能撞上需要提示的状态：先授租约，让提示被抑制并记录，而不是弹窗
    setQuiet(pid, timeoutMs + 15000);
    const reqId = (syncSeq = ((syncSeq + 1) & 0x7fffffff) | 1) >>> 0;
    if (!PostMessageW(watcher.hwnd, MSG_FORCE_SYNC, reqId, null)) {
      return { supported: false, reason: 'PostMessage(GMSave.ForceSync) 失败' };
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(120);
      const blk = decodeSyncBlock(s);
      if (blk.reqId === reqId) {
        // The sync just (re)loaded the project, so the load report describes
        // exactly what happened in this round: warnings on success, errors +
        // the failed flag when the load aborted. Reading it here is what makes
        // the fix→sync loop driveable by an agent.
        const report = readLoadReport(pid);
        const out = {
          supported: true,
          applicable: true,
          req_id: reqId,
          status: blk.status,
          status_name: SYNC_STATUS[blk.status] ?? `unknown(${blk.status})`,
          detail: blk.detail,
          detail_text: SYNC_DETAIL[`${blk.status}:${blk.detail}`] ?? null,
          project_path: proj.path,
          project_format: proj.format,
        };
        if (report) {
          out.loadReport = report;
          out.warnings = report.warnings;
          if (report.errors.length) out.errors = report.errors;
        }
        return out;
      }
    }
    return {
      supported: true,
      timeout: true,
      req_id: reqId,
      reason: `已投递 ForceSync（req ${reqId}）但 ${timeoutMs}ms 内没有结果；IDE 主线程可能被长操作占用`,
    };
  } finally {
    closeSyncView(s);
  }
}

/** status 汇报用：该 IDE 的同步通道就绪状态（只探测，不投递） */
export function syncCapability(pid) {
  if (!findWatcherWindows().some((w) => w.pid === pid)) return 'no-watcher';
  const s = openSyncView(pid);
  if (!s) return 'no-channel';
  try {
    const blk = decodeSyncBlock(s);
    if (blk.magic !== GM_SYNC_MAGIC) return 'no-channel';
    const parts = [];
    if (blk.caps & GM_SYNC_CAP_QUIET) parts.push('quiet');
    if (blk.caps & GM_SYNC_CAP_LOAD_REPORT) parts.push('load-report');
    return parts.length ? `ready+${parts.join('+')}` : 'ready';
  } finally {
    closeSyncView(s);
  }
}

// ---------- 核心：当前工程路径（纯外部 RPM 读取） ----------

let gbkDecoder = null;
try {
  gbkDecoder = new TextDecoder('gbk'); // Node 14+ 官方构建带 full-ICU
} catch {
  try {
    gbkDecoder = new TextDecoder('gb18030');
  } catch {
    /* 无 ICU 时退化为 latin1（路径含中文会乱码，但功能不断） */
  }
}

/** IDE 主模块基址（GM8.0 为 2000 年代 Delphi 链接产物，无 ASLR，兜底 0x400000） */
function ideModuleBase(pid) {
  const snap = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid);
  if (!snap) return 0x400000;
  try {
    const entry = { dwSize: koffi.sizeof(MODULEENTRY32W) };
    if (Module32FirstW(snap, entry)) {
      const base = Number(entry.modBaseAddr);
      if (base > 0x10000) return base;
    }
  } catch {
    /* fallthrough */
  } finally {
    CloseHandle(snap);
  }
  return 0x400000;
}

/**
 * 读取 IDE 当前打开的工程文件路径（GM80_ProjectPath，GM 自己的加载/保存都会写它）。
 * 返回 { path, reason? }：path 为 null 表示没打开工程或读不到（不是错误）。
 */
export function getProjectPath(pid) {
  const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!h) return { path: null, reason: 'OpenProcess 失败' };
  try {
    const base = ideModuleBase(pid);
    const ptrBuf = Buffer.alloc(4); // 32 位进程的指针宽 4 字节
    const nBuf = Buffer.alloc(8);
    if (!ReadProcessMemory(h, base + GM_PROJECT_PATH_RVA, ptrBuf, 4, nBuf)) {
      return { path: null, reason: '读工程路径指针失败' };
    }
    const ptr = ptrBuf.readUInt32LE(0);
    if (ptr < 0x10000 || ptr > 0x7fffffff) return { path: null }; // 空指针：没打开工程
    const strBuf = Buffer.alloc(GM_PATH_MAX);
    if (!ReadProcessMemory(h, ptr, strBuf, GM_PATH_MAX, nBuf)) {
      return { path: null, reason: '读工程路径内容失败' };
    }
    let end = strBuf.indexOf(0);
    if (end < 0) end = GM_PATH_MAX;
    const s = (gbkDecoder ? gbkDecoder.decode(strBuf.subarray(0, end)) : strBuf.toString('latin1')).trim();
    if (!s || !/[\\/]/.test(s)) return { path: null }; // 不像路径：没打开工程
    return { path: s };
  } finally {
    CloseHandle(h);
  }
}

/** 工程格式：'gm80'（GMSave 文本工程目录）/ 'native'（.gmk/.gm6/.gmd 原生二进制）/ 'unknown' */
export function projectFormat(path) {
  if (!path) return null;
  const p = path.toLowerCase();
  if (p.endsWith('.gm80')) return 'gm80';
  if (p.endsWith('.gmk') || p.endsWith('.gm6') || p.endsWith('.gmd')) return 'native';
  return 'unknown';
}

/** 工程所在目录：.gm80 是元数据文件的父目录（即受监视的工程文件夹） */
export function projectFolder(path) {
  if (!path) return null;
  const i = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return i > 0 ? path.slice(0, i) : null;
}

function projectInfo(pid) {
  const p = getProjectPath(pid);
  return {
    path: p.path,
    reason: p.reason,
    format: projectFormat(p.path),
    folder: projectFolder(p.path),
  };
}

// 游戏 from IDE 运行时的工作目录 = IDE 眼里工程路径的父目录：.gmk 系是文件
// 所在目录；.gm80 的工程路径指到受监视文件夹，再上一层才是运行目录
// （游戏按相对路径寻址的资源都在这一层）。
export function gameWorkingDir(projPath, format) {
  const base = format === 'gm80' ? projectFolder(projPath) : projPath;
  return base ? path.dirname(base) : null;
}

// 把内容写到游戏工作目录下的相对路径（自动建父目录），返回落点绝对路径。
// relPath 用 / 或 \ 均可；服务器不解释文件名与内容——那些是调用方与游戏的约定。
export function writeGameFile(projPath, format, relPath, content) {
  const rel = relPath.replace(/\\/g, '/');
  const target = path.join(gameWorkingDir(projPath, format), ...rel.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

// 自动应答文件的落点与内容：游戏在 debugMode 下会弹「Select save data」原生模态框，
// 没人应答就吊住整个 MCP 桥。内容 0 = 不读档、落标题（1/2/3 才是直选该档）。
export const AUTO_PREFILE = { file: 'Debug/MCP/autoslot.txt', content: '0' };

// 清掉上一轮运行留下的 fatal 标记，免得本次运行读到旧结论。
// 返回删除失败项；调用方只当警告，不阻断运行。
export function clearRunMarkers(workDir) {
  const failed = [];
  for (const name of ['fatal.json', 'fatal.reported.json']) {
    const target = path.join(workDir, 'Debug', 'MCP', name);
    if (!fs.existsSync(target)) continue;
    try {
      fs.unlinkSync(target);
    } catch (e) {
      failed.push({ file: target, error: String(e?.message ?? e) });
    }
  }
  return failed;
}

// 决定本次运行前要落哪个文件。prefile 三态：
// - 对象：照给定路径与内容写，写不成就返回错误、本次不运行；
// - false：一个字节都不写，留给故意观察原生弹窗的场合；
// - 省略：游戏工作目录下存在 Debug/MCP 目录时写自动应答文件（只看目录，
//   与工程名无关），此时属于便利行为，写不进去就放弃，不挡运行。
// 返回 { file, auto } 或 { error }；auto 为真表示文件是自动补的。
export function resolvePrefile(proj, prefile, warn) {
  const workDir = proj.path && (proj.format === 'gm80' || proj.format === 'native')
    ? gameWorkingDir(proj.path, proj.format)
    : null;
  let spec = prefile;
  let auto = false;
  if (spec === undefined) {
    if (!workDir || !fs.existsSync(path.join(workDir, 'Debug', 'MCP'))) return { file: null, auto: false };
    spec = AUTO_PREFILE;
    auto = true;
  }
  if (spec === false) return { file: null, auto: false };
  const rel = String(spec.file ?? '').trim().replace(/\\/g, '/');
  if (!rel || path.isAbsolute(rel) || rel.split('/').includes('..')) {
    return { error: 'prefile.file 必须是游戏工作目录下的相对路径（不允许绝对路径与 .. 逃逸），未运行' };
  }
  if (!workDir) {
    return { error: 'prefile：确定不了 IDE 当前工程路径（没打开工程？），无法定位游戏工作目录，未运行' };
  }
  try {
    return { file: writeGameFile(proj.path, proj.format, rel, String(spec.content ?? '')), auto };
  } catch (e) {
    if (auto) {
      warn.push(`自动应答文件写入失败（${e?.message ?? e}）：游戏可能弹选档框，把 MCP 桥吊住`);
      return { file: null, auto: false };
    }
    return { error: `prefile 写入失败：${e?.message ?? e}，未运行` };
  }
}

// ---------- 核心：停止游戏 ----------

/** 目标进程的可见顶层窗口（GM8 游戏主窗口类与 IDE 不同，按 pid + 可见性筛选即可） */
function gameMainWindowHwnds(pid) {
  const out = [];
  for (let h = FindWindowExW(null, null, null, null); h; h = FindWindowExW(null, h, null, null)) {
    if (windowPid(h) === pid && IsWindowVisible(h)) out.push(h);
  }
  return out;
}

async function stopOneGame(g, graceMs) {
  const out = { pid: g.pid, path: g.path };
  const h = OpenProcess(
    PROCESS_SYNCHRONIZE | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, g.pid);
  if (!h) {
    return { ...out, method: 'failed', reason: 'OpenProcess 失败：进程可能已退出，或权限不足' };
  }
  try {
    // WM_CLOSE 优雅退出（等同点窗口 X）。游戏刚启动时主窗口可能尚未创建/
    // 尚不可见，所以宽限期内每 150ms 重扫一遍补发，窗口一出现就能收到。
    const posted = new Set();
    const deadline = Date.now() + Math.max(0, graceMs);
    while (graceMs > 0) {
      for (const w of gameMainWindowHwnds(g.pid)) {
        if (!posted.has(w)) {
          PostMessageW(w, WM_CLOSE, 0, null);
          posted.add(w);
        }
      }
      if (WaitForSingleObject(h, 150) === WAIT_OBJECT_0) break;
      if (Date.now() >= deadline) break;
    }
    if (WaitForSingleObject(h, 0) === WAIT_OBJECT_0) {
      return { ...out, method: posted.size ? 'wm_close' : 'exited' };
    }
    // 优雅退出超时：强杀（游戏没有需要保存的状态，杀掉后 IDE 的运行管线
    // 会正常感知进程退出并清理临时 exe，与用户点 X 无异）
    TerminateProcess(h, 0);
    if (WaitForSingleObject(h, 5000) === WAIT_OBJECT_0) {
      return { ...out, method: 'terminated' };
    }
    return { ...out, method: 'failed', reason: 'TerminateProcess 后 5s 仍未确认退出' };
  } finally {
    CloseHandle(h);
  }
}

/**
 * 停止游戏进程。先 WM_CLOSE（等同点窗口 X，游戏走正常退出流程），
 * graceMs 毫秒内没退出再 TerminateProcess。目标集合：
 *   pid 给定 → 只停这个进程（校验它是正在运行的 gm_ttt 游戏）；
 *   否则 → 该 instance 的 IDE 启动的全部游戏（ppid 归因）。
 * 没有游戏在跑 = 成功无操作（幂等）。
 */
export async function stopGames({ pid = null, instance, graceMs = 3000 } = {}) {
  const games = gamesRunning();
  if (pid != null) {
    const targets = games.filter((g) => g.pid === pid);
    if (!targets.length) {
      return {
        ok: false,
        code: 7,
        kind: 'stop',
        reason: `pid ${pid} 不是正在运行的 GM8 游戏进程；status 列出当前游戏进程`,
      };
    }
    const stopped = [];
    for (const g of targets) stopped.push(await stopOneGame(g, graceMs));
    return finishStop(stopped, null, null);
  }
  const wins = findIdeWindows();
  if (!wins.length) {
    return { ok: false, code: 1, kind: 'stop', reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' };
  }
  const r = resolveInstance(wins, instance);
  if (r.error) {
    return { ok: false, code: 4, kind: 'stop', reason: r.reason, instances: wins.map(briefInstance) };
  }
  const ide = r.target;
  const targets = games.filter((g) => g.ppid === ide.pid);
  if (!targets.length) {
    return {
      ok: true,
      code: 0,
      kind: 'stop',
      headline: '目标 IDE 当前没有正在运行的游戏',
      stopped: [],
      instance: briefInstance(ide, wins.indexOf(ide)),
    };
  }
  const stopped = [];
  for (const g of targets) stopped.push(await stopOneGame(g, graceMs));
  return finishStop(stopped, ide, wins.indexOf(ide));
}

function finishStop(stopped, ide, ideIndex) {
  const failed = stopped.filter((s) => s.method === 'failed');
  const res = {
    kind: 'stop',
    stopped,
    ...(ide ? { instance: briefInstance(ide, ideIndex) } : {}),
  };
  if (failed.length) {
    return {
      ...res,
      ok: false,
      code: 5,
      headline: `失败（退出码 5）：${failed.length}/${stopped.length} 个游戏进程未能停止`,
    };
  }
  return {
    ...res,
    ok: true,
    code: 0,
    headline: `已停止 ${stopped.length} 个游戏进程（${stopped.map((s) => s.method).join(', ')}）`,
  };
}

// ---------- action 库查询（解析 GM8 安装目录 lib\*.lib） ----------
//
// GM8 调色板上的每个 D&D 动作都来自 .lib 文件里的模板定义；对象 .gml 里
// YYD ACTION 块的 lib_id/action_id 就是查这张表的键（7 个标准库 lib_id 全是 1，
// action_id 按百位分库且全局唯一；两个汉化增强库 lib_id=740409）。
// 格式来自 IDA 反编译（sub_4EB900 库级 / sub_4EB3F8 动作级），并与 IDE 进程
// 内存里的模板库 262/262 条逐字段对照验证：
//   lib:    u32 版本(500..520) → str 标题 → u32 lib_id → str 作者 → u32 ver2 →
//           f64 日期 → str info → str website → u32 flag → u32 x52 →
//           u32 count → count × action（文件尾无多余数据）
//   action: u32 版本 → str caption → u32 id → 图标(u32 size + bytes) →
//           u32 hidden → u32 advanced → [u32 若版本≥520] → str desc →
//           str list_text → str hint → u32 kind → u32 palette_idx →
//           u32 is_condition → u32 applies_to → u32 can_be_relative →
//           u32 param_count → u32 槽容量(恒 8) → 槽容量×(str 标题, u32 类型,
//           str 默认值, str 菜单项) → u32 exec_type → str 函数名/code → str strB
// 布尔字段在文件里占 4 字节（读取函数 sub_4EA990 是 TStream.Read(...,4)），
// 内存对象里才是 1 字节 Delphi Boolean（GMSave gm80_action_fill_in 按字节拷贝）。
// 字符串 = u32 字节长 + GBK 内容，无结尾 NUL。

const GM_ACTION_KIND_NAMES = {
  0: '普通', 1: '分组开始', 2: '分组结束', 3: 'Else', 4: '退出事件',
  5: 'Repeat', 6: '变量', 7: '执行代码', 8: '空占位', 9: '分隔线', 10: '分组标题',
};
const GM_ARG_TYPE_NAMES = {
  0: '表达式', 1: '字符串', 2: '字符串或表达式', 3: '布尔', 4: '菜单',
  5: '精灵', 6: '声音', 7: '背景', 8: '路径', 9: '脚本',
  10: '物体', 11: '房间', 12: '字体', 13: '颜色', 14: '时间轴', 15: '字体描述串',
};

function parseLibAction(r) {
  const version = r.u32();
  if (version < 500 || version > 520) throw new Error(`动作版本 ${version} @0x${(r.pos - 4).toString(16)}`);
  const a = { version, caption: r.str(), id: r.u32() };
  const iconSize = r.u32();
  r.bytes(iconSize); // 图标 BMP：查询不需要，跳过
  a.hidden = r.u32() !== 0;
  a.advanced = r.u32() !== 0;
  if (version >= 520) r.u32(); // 版本 520 追加布尔
  a.desc = r.str();      // 描述，常带 [action_xxx] 英文标签
  a.list_text = r.str(); // 动作列表摘要（@N=参数值占位，@FI 等为格式标记）
  a.hint = r.str();      // 参数编辑器提示（@w/@r/@N 标记）
  a.kind = r.u32();
  a.palette_idx = r.u32();
  a.is_condition = r.u32() !== 0;
  a.applies_to = r.u32() !== 0;
  a.can_be_relative = r.u32() !== 0;
  a.param_count = r.u32();
  const slots = r.u32();
  if (slots > 64) throw new Error(`参数槽容量异常 ${slots}`);
  a.params = [];
  for (let j = 0; j < slots; j++) {
    const p = { caption: r.str(), type: r.u32(), def: r.str(), menu: r.str() };
    if (j < a.param_count) a.params.push(p);
  }
  a.exec_type = r.u32(); // 0=无（IDE 硬编码转换） 1=函数 2=代码
  a.fn_name = r.str();   // exec 1/2 时的函数名；kind 7 时为空（代码在动作实例里）
  a.strB = r.str();
  return a;
}

function parseLibFile(file) {
  const buf = fs.readFileSync(file);
  const r = {
    buf, pos: 0,
    u32() { const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v; },
    f64() { const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; },
    str() {
      const len = this.u32();
      const s = gbkDecoder ? gbkDecoder.decode(this.buf.subarray(this.pos, this.pos + len)) : this.buf.toString('latin1', this.pos, this.pos + len);
      this.pos += len;
      return s;
    },
    bytes(n) { const b = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return b; },
  };
  const version = r.u32();
  if (version < 500 || version > 520) throw new Error(`库版本 ${version}`);
  const lib = { version, caption: r.str(), lib_id: r.u32(), author: r.str() };
  r.u32(); // ver2 (600)
  r.f64(); // 日期
  r.str(); // info
  r.str(); // website
  r.u32(); // flag
  r.u32(); // x52
  const count = r.u32();
  lib.actions = [];
  for (let i = 0; i < count; i++) {
    const a = parseLibAction(r);
    a.lib_file = path.basename(file);
    a.lib_caption = lib.caption;
    a.lib_id = lib.lib_id;
    lib.actions.push(a);
  }
  return lib;
}

let g_actionLibs = null;

/** 解析安装目录 lib\*.lib 并建索引；找不到时返回 { error } */
export function loadActionLibs() {
  if (g_actionLibs) return g_actionLibs;
  const exe = findGameMakerExe();
  if (!exe) return { error: '没找到 Game_Maker.exe（注册表与 Program Files 扫描都失败），无法定位 lib 目录' };
  const libDir = path.join(path.dirname(exe), 'lib');
  let files;
  try {
    files = fs.readdirSync(libDir).filter((f) => /\.lib$/i.test(f)).sort();
  } catch {
    return { error: `安装目录下没有 lib 文件夹：${libDir}` };
  }
  const libs = [];
  for (const f of files) {
    try {
      libs.push(parseLibFile(path.join(libDir, f)));
    } catch (e) {
      return { error: `解析 ${f} 失败：${e.message}` };
    }
  }
  const byId = new Map(); // action_id → [entry]（跨库同 id 如分隔线 999 会有多条）
  for (const lib of libs)
    for (const a of lib.actions) {
      if (!byId.has(a.id)) byId.set(a.id, []);
      byId.get(a.id).push(a);
    }
  g_actionLibs = { libDir, libs, byId };
  return g_actionLibs;
}

const actionTag = (a) => (a.desc.match(/\[([a-z_0-9]+)\]/i) || [])[1] || null;

/** YYD 参数值转义，与 GMSave 保存侧 encode_delimit 逐条对应 */
function yydEscape(s) {
  let out = String(s).replaceAll('\\', '\\\\').replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  out = out.replaceAll('*/', '*\\/');
  return out;
}

/**
 * 生成可粘贴的 YYD ACTION 块。字段集与 GMSave 保存侧（gm80_save.cpp）一致：
 * relative 仅当模板 can_be_relative；applies_to 仅当模板 applies_to；
 * kind 0 输出 invert + arg0..N；kind 5 输出 repeats；kind 6 输出 var_name/var_value；
 * kind 7 无参数行，块后跟 GML 代码。argValues 缺省用库内默认值。
 */
export function yydActionBlock(a, argValues) {
  const L = ['/*"/*\'/**//* YYD ACTION', `lib_id=${a.lib_id}`, `action_id=${a.id}`];
  if (a.can_be_relative) L.push('relative=0');
  if (a.applies_to) L.push('applies_to=self');
  if (a.kind === 0) {
    L.push('invert=0');
    a.params.forEach((p, j) => L.push(`arg${j}=${yydEscape(argValues?.[j] ?? p.def)}`));
  } else if (a.kind === 5) {
    L.push(`repeats=${yydEscape(argValues?.[0] ?? a.params[0]?.def ?? '')}`);
  } else if (a.kind === 6) {
    L.push(`var_name=${yydEscape(argValues?.[0] ?? a.params[0]?.def ?? '')}`);
    L.push(`var_value=${yydEscape(argValues?.[1] ?? a.params[1]?.def ?? '')}`);
  }
  L.push('*/');
  // 与 GMSave 保存侧一致：块以 */ + CRLF 结尾；kind 7 的 GML 代码紧随其后
  return L.join('\r\n') + '\r\n';
}

function actionDetailText(a) {
  const tag = actionTag(a);
  const kindName = GM_ACTION_KIND_NAMES[a.kind] ?? `未知(${a.kind})`;
  const execName = a.kind === 7 ? '代码（GML 存在动作实例里）' : a.exec_type === 1 ? `函数 ${a.fn_name || '—'}` : a.exec_type === 2 ? (a.fn_name ? `代码包装 ${a.fn_name}` : '代码') : '无（IDE 按 id 硬编码转换）';
  const lines = [];
  lines.push(`动作 ${a.id}「${a.desc || a.caption}」${tag ? `（标签 ${tag}）` : ''} — ${a.lib_caption}（${a.lib_file}，lib_id=${a.lib_id}）`);
  if (a.list_text && a.list_text !== a.desc) lines.push(`动作列表显示：${a.list_text}`);
  if (a.hint) lines.push(`参数提示：${a.hint}`);
  lines.push(`类型：${kindName}（kind ${a.kind}）｜执行：${execName}`);
  lines.push(`适用对象(applies_to)：${a.applies_to ? '可选' : '无此概念'}｜可相对(relative)：${a.can_be_relative ? '是' : '否'}｜条件动作(question)：${a.is_condition ? '是' : '否'}${a.hidden ? '｜隐藏动作（调色板不显示）' : ''}`);
  if (a.kind === 0 || a.kind === 5 || a.kind === 6) {
    lines.push('参数：');
    a.params.forEach((p, j) => {
      const tn = GM_ARG_TYPE_NAMES[p.type] ?? `类型${p.type}`;
      const menu = p.menu && p.menu !== 'item 1|item 2' ? ` 可选值: ${p.menu}` : '';
      lines.push(`  arg${j} [${tn}] ${p.caption || '（无标题）'} 默认 ${JSON.stringify(p.def)}${menu}`);
    });
    if (!a.params.length) lines.push('  （无参数）');
  } else {
    lines.push('参数：无（该 kind 不走 arg0..N 参数行）');
  }
  lines.push('YYD ACTION 模板（可直接粘进对象 .gml 的事件段，参数值按需替换）：');
  if (a.kind === 7) lines.push('(kind 7：模板之后直接接着写这个动作要执行的 GML 代码)');
  lines.push(yydActionBlock(a));
  return lines.join('\n');
}

function actionListText(libs) {
  const lines = ['GM8 全部 D&D 动作（按库文件；编号查/名称查用 action_info 工具）：'];
  for (const lib of libs) {
    lines.push(`\n【${lib.caption}】${path.basename(lib.actions[0]?.lib_file ?? '')} — ${lib.actions.length} 项`);
    for (const a of lib.actions) {
      const kindName = GM_ACTION_KIND_NAMES[a.kind] ?? a.kind;
      if (a.kind === 8) continue; // 空占位不列
      const mark = a.kind === 9 || a.kind === 10 ? '— ' : '';
      const tag = actionTag(a);
      lines.push(`  ${mark}${a.id} ${a.desc || a.caption}${tag ? ` [${tag}]` : ''}（${kindName}${a.is_condition ? '/条件' : ''}${a.hidden ? '/隐藏' : ''}）`);
    }
  }
  return lines.join('\n');
}

/**
 * 查询动作：纯数字按 action_id（可能多条：分隔线 999 等跨库同 id），
 * 其余按名称/英文标签/描述子串匹配（大小写不敏感）。
 */
export function queryActions(query) {
  const al = loadActionLibs();
  if (al.error) return { error: al.error };
  const q = String(query).trim();
  if (/^\d+$/.test(q)) {
    return { matches: al.byId.get(Number(q)) ?? [] };
  }
  const needle = q.toLowerCase();
  const matches = [];
  for (const lib of al.libs)
    for (const a of lib.actions) {
      const tag = actionTag(a);
      if (
        (a.desc && a.desc.toLowerCase().includes(needle)) ||
        (a.list_text && a.list_text.toLowerCase().includes(needle)) ||
        (tag && tag.toLowerCase().includes(needle))
      )
        matches.push(a);
    }
  return { matches };
}

/**
 * 生成 ACTIONS.md 知识库文档（全量动作表 + 每动作模板），写到 mcp 目录。
 */
function writeActionsMarkdown(outPath) {
  const al = loadActionLibs();
  if (al.error) throw new Error(al.error);
  const md = [];
  md.push('# GM8 D&D 动作总表（自动生成，勿手改）');
  md.push('');
  md.push(`来源：GM8 安装目录 \`lib\\*.lib\`（${al.libs.length} 个文件，共 ${al.libs.reduce((n, l) => n + l.actions.length, 0)} 条模板），`);
  md.push('由 `node server.mjs actions-md` 从二进制 .lib 解析生成。查询请用 MCP 工具 `action_info`。');
  md.push('');
  md.push('字段说明：`kind` 0=普通 1=分组开始 2=分组结束 3=Else 4=退出事件 5=Repeat 6=变量 7=执行代码 8=空占位 9=分隔线 10=分组标题；');
  md.push('参数类型：0=表达式 1=字符串 2=字符串或表达式 3=布尔 4=菜单 5=精灵 6=声音 7=背景 8=路径 9=脚本 10=物体 11=房间 12=字体 13=颜色 14=时间轴 15=字体描述串。');
  md.push('');
  for (const lib of al.libs) {
    md.push(`## ${lib.caption}（lib_id=${lib.lib_id}，${lib.actions.length} 项）`);
    md.push('');
    for (const a of lib.actions) {
      if (a.kind === 8) continue;
      const tag = actionTag(a);
      md.push(`### ${a.id} ${a.desc || a.caption}${tag ? ` \`${tag}\`` : ''}`);
      md.push('');
      md.push('```');
      md.push(actionDetailText(a));
      md.push('```');
      md.push('');
    }
  }
  fs.writeFileSync(outPath, md.join('\n'), 'utf8');
  return outPath;
}


/**
 * 定位 Game_Maker.exe：先读用户指明的注册表值
 * HKCU\Software\Game Maker\Version 8\Preferences\Directory（安装根目录），
 * 读不到再扫描 Program Files (x86) 下的 *amemaker 8.0* 目录兜底。
 */
function findGameMakerExe() {
  const buf = Buffer.alloc(1024);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(buf.length);
  if (RegGetValueW(HKEY_CURRENT_USER, 'Software\\Game Maker\\Version 8\\Preferences', 'Directory', RRF_RT_REG_SZ, null, buf, len) === 0) {
    const bytes = Math.min(len.readUInt32LE(0), buf.length);
    const dir = buf.toString('utf16le', 0, Math.floor(bytes / 2) * 2).split('\0')[0].trim();
    if (dir) {
      const cands = /\.exe$/i.test(dir) ? [dir] : [path.join(dir, 'Game_Maker.exe')];
      for (const c of cands) {
        if (fs.existsSync(c)) return c;
      }
    }
  }
  try {
    const root = 'C:\\Program Files (x86)';
    for (const d of fs.readdirSync(root)) {
      if (!/amemaker 8\.0/i.test(d)) continue;
      const c = path.join(root, d, 'Game_Maker.exe');
      if (fs.existsSync(c)) return c;
    }
  } catch {
    /* fallthrough */
  }
  return null;
}

/**
 * 把用户给的工程路径规整成传给 Game_Maker.exe 的命令行参数：
 * .gmk/.gm6/.gmd 文件直接用；.gm80 元数据文件直接用；.gm80 工程文件夹自动
 * 定位里面的同名元数据文件（GMSave 约定 X.gm80\X.gm80）。
 */
function resolveProjectArg(input) {
  let p = path.resolve(String(input).trim().replace(/^"|"$/g, ''));
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    throw new Error(`路径不存在：${p}`);
  }
  if (st.isDirectory()) {
    const base = path.basename(p);
    if (!/\.gm80$/i.test(base)) {
      throw new Error(`目录不是 .gm80 工程文件夹：${p}`);
    }
    const meta = path.join(p, base);
    if (!fs.existsSync(meta)) {
      throw new Error(`工程文件夹里没找到同名元数据文件：${meta}`);
    }
    return { file: meta, format: 'gm80' };
  }
  const ext = path.extname(p).toLowerCase();
  if (!['.gm80', '.gmk', '.gm6', '.gmd'].includes(ext)) {
    throw new Error(`不支持的工程类型：${p}（需要 .gm80/.gmk/.gm6/.gmd）`);
  }
  return { file: p, format: ext === '.gm80' ? 'gm80' : 'native' };
}

/**
 * 打开工程。三种情形：
 *   - 某个已运行的 IDE 里已经打开着同一个工程 → 直接返回它，不再开第二个进程
 *     （同一工程开两份，两边互相覆盖磁盘，合并流会被另一个进程的保存搅乱）；
 *   - 同一个工程没有开着 → 启动新 IDE 进程加载它（换成另一个工程也不限制）；
 *   - 新进程起来了但工程没载入成功 → 读 GMSave 载入报告，返回真实错误，
 *     而不是只说"超时没等到"。
 * detached 启动：MCP 进程退出不影响 IDE。
 */
export async function openProject({ path: projPath, timeoutMs = 30000 } = {}) {
  if (!projPath || typeof projPath !== 'string') {
    return { ok: false, code: 7, reason: '缺少 path 参数（.gm80 元数据文件/工程文件夹，或 .gmk/.gm6/.gmd 文件）' };
  }
  let arg;
  try {
    arg = resolveProjectArg(projPath);
  } catch (e) {
    return { ok: false, code: 7, reason: e.message };
  }
  const want = path.resolve(arg.file).toLowerCase();

  // 同一工程已经在某个 IDE 里开着 → 复用它，不再起第二个进程。
  for (const w of findIdeWindows()) {
    const p = getProjectPath(w.pid);
    if (p.path && p.path.toLowerCase() === want) {
      const report = readLoadReport(w.pid);
      return {
        ok: true,
        code: 0,
        reused: true,
        headline: `工程已在运行的 IDE (pid ${w.pid}) 里打开，未启动新进程`,
        pid: w.pid,
        title: windowTitle(w.hwnd),
        project: projectInfo(w.pid),
        requested: arg.file,
        match: true,
        loadReport: report ?? undefined,
        warnings: report?.warnings?.length ? report.warnings : undefined,
      };
    }
  }

  const exe = findGameMakerExe();
  if (!exe) {
    return { ok: false, code: 1, reason: '找不到 Game_Maker.exe：注册表 Directory 与 Program Files 兜底都未命中' };
  }
  const before = new Set(findIdeWindows().map((w) => w.pid));
  let child;
  try {
    // GMSAVE_QUIET_MS：让新进程在启动加载期也处于静默租约内，把诊断/扩展缺失
    // 这类提示抑制成记录而不是弹窗（GMSave 载入后自行读取该环境变量）
    child = nodeSpawn(exe, [arg.file], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GMSAVE_QUIET_MS: String(timeoutMs) },
    });
    child.unref();
  } catch (e) {
    return { ok: false, code: 1, reason: `启动 Game_Maker.exe 失败：${e.message}`, exe };
  }
  child.on('error', () => {}); // detached 进程的错误不能让它变成 unhandled 崩掉本进程
  const deadline = Date.now() + timeoutMs;
  let fresh = null;
  while (Date.now() < deadline) {
    await sleep(300);
    fresh = findIdeWindows().find((w) => !before.has(w.pid));
    if (fresh) break;
  }
  if (!fresh) {
    return { ok: false, code: 6, reason: `${timeoutMs}ms 内没等到新的 IDE 主窗口，常见原因是启动慢或被安全软件拦截`, exe, requested: arg.file };
  }
  while (Date.now() < deadline) {
    await sleep(300);
    if (!IsWindow(fresh.hwnd)) {
      return { ok: false, code: 6, reason: '新 IDE 主窗口在载入工程期间消失，进程可能已崩溃', pid: fresh.pid, requested: arg.file };
    }
    // 报告才是权威，路径不是。载入失败时 GM80_ProjectPath 会有一段时间有值
    // （GM 的失败分支要等它自己弹完框才清），先判路径就会把"打开失败"报成
    // "载入完成"。
    const report = readLoadReport(fresh.pid);
    if (report && (report.failed || report.blocked)) {
      return {
        ok: false,
        code: 9,
        pid: fresh.pid,
        reason: report.blocked
          ? '工程载入被预检拒绝（磁盘状态无法载入），IDE 里没有打开该工程'
          : '工程载入失败，IDE 内存处于半初始化状态；按 loadReport.errors 修好磁盘后重新打开',
        requested: arg.file,
        loadReport: report,
      };
    }
    // 路径出现说明 GM 已经写了 GM80_ProjectPath。但这条路径可能在任何时刻
    // 出现（包括载入失败前），所以只认"与请求的工程一致"的那条——不一致就
    // 继续等，别把一个还没落定的状态当成功。
    const p = getProjectPath(fresh.pid);
    if (p.path && p.path.toLowerCase() === want) {
      // .gm80 的报告可能比路径晚几拍落地（Release 实测如此），等一小段让
      // 报告有机会覆盖它；期间只要报告给出失败就按失败返回。
      await sleep(600);
      const late = readLoadReport(fresh.pid);
      if (late && (late.failed || late.blocked)) {
        return {
          ok: false,
          code: 9,
          pid: fresh.pid,
          reason: late.blocked
            ? '工程载入被预检拒绝（磁盘状态无法载入），IDE 里没有打开该工程'
            : '工程载入失败，IDE 内存处于半初始化状态；按 loadReport.errors 修好磁盘后重新打开',
          requested: arg.file,
          loadReport: late,
        };
      }
      return {
        ok: true,
        code: 0,
        headline: `新 IDE (pid ${fresh.pid}) 已启动，工程载入完成`,
        pid: fresh.pid,
        title: windowTitle(fresh.hwnd),
        project: projectInfo(fresh.pid),
        requested: arg.file,
        match: true,
        exe,
        loadReport: late ?? report ?? undefined,
        warnings: (late ?? report)?.warnings?.length
          ? (late ?? report).warnings
          : undefined,
      };
    }
  }
  const tail = readLoadReport(fresh.pid);
  return {
    ok: false,
    code: 6,
    pid: fresh.pid,
    reason: `IDE 已启动但工程未在 ${timeoutMs}ms 内载入完成（大工程可加大 timeout_ms；也可能 IDE 弹了对话框等人工确认）`,
    requested: arg.file,
    loadReport: tail ?? undefined,
  };
}

// GM 的 16 个"标题栏 *"脏标志（每类资源一个字节，0=干净，任何类别非 0 即有未
// 保存修改）。地址抄自 GMSave 仓库 GMSave/gm80_addresses.h 的 ADDR_DIRTY_FLAGS，
// 两边同步维护。只读不改。
const GM_DIRTY_FLAG_RVAS = [
  0x1e945c, 0x1f61e8, 0x1efce8, 0x1efca0,
  0x1efcf4, 0x1efc38, 0x1efcfc, 0x1efd0c,
  0x1efd04, 0x1efd3c, 0x1f61f8, 0x1f6248,
  0x2000b4, 0x1f6210, 0x1efd14, 0x1f1c98,
];

/** IDE 是否有未保存修改：true/false；读不到（权限/结构变化）为 null */
function readIdeDirty(pid) {
  const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
  if (!h) return null;
  try {
    const base = ideModuleBase(pid);
    const buf = Buffer.alloc(1);
    const n = Buffer.alloc(8);
    for (const rva of GM_DIRTY_FLAG_RVAS) {
      if (!ReadProcessMemory(h, base + rva, buf, 1, n)) return null;
      if (buf[0] !== 0) return true;
    }
    return false;
  } catch {
    return null;
  } finally {
    CloseHandle(h);
  }
}

/**
 * 请求一个 IDE 实例退出（WM_CLOSE，等同点 IDE 的 X）。
 * MCP 通道不弹模态窗：关闭前读 GM 脏标志预检，有未保存修改时直接拒绝（code 5），
 * 因为 WM_CLOSE 会让 GM 弹自己的保存确认框等人工处理。需要放弃未保存内容时
 * 传 discardUnsaved=true，直接 TerminateProcess 结束该 IDE。
 */
export async function closeIde({ instance, timeoutMs = 10000, stopGames: stopGamesFirst = false, discardUnsaved = false } = {}) {
  const wins = findIdeWindows();
  if (!wins.length) {
    return { ok: false, code: 1, reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' };
  }
  const r = resolveInstance(wins, instance);
  if (r.error) {
    return { ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) };
  }
  const ide = r.target;
  const idx = wins.indexOf(ide);
  const dirty = readIdeDirty(ide.pid);
  const games = gamesRunning().filter((g) => g.ppid === ide.pid);
  const gamesNote = games.length
    ? `该 IDE 启动的 ${games.length} 个游戏进程不受关闭影响，仍在运行（可用 stop_game 关闭）`
    : null;
  if (dirty === true && !discardUnsaved) {
    return {
      ok: false,
      code: 5,
      closed: false,
      unsaved_changes: true,
      reason: 'IDE 有未保存修改：关闭会弹出 GM 的保存确认框，而 MCP 通道不弹模态窗，因此拒绝',
      hint: '该实例有未保存修改；discard_unsaved:true 会强制结束进程并丢弃这些修改',
      ...(gamesNote ? { note: gamesNote } : {}),
      instance: briefInstance(ide, idx),
    };
  }
  if (dirty === true && discardUnsaved) {
    // 强制路径：不投 WM_CLOSE（会弹保存确认框），直接结束进程。未保存内容丢失
    // 是调用方显式选择的结果。带 SYNCHRONIZE 才能在结束后有限等待其真正退出。
    if (stopGamesFirst && games.length) {
      await stopGames({ instance, graceMs: 3000 });
    }
    const h = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, ide.pid);
    if (!h) {
      return {
        ok: false,
        code: 6,
        closed: false,
        unsaved_changes: true,
        reason: `OpenProcess(PROCESS_TERMINATE) 失败，无法强制结束 IDE (pid ${ide.pid})`,
        instance: briefInstance(ide, idx),
      };
    }
    let killed = false;
    try {
      killed = !!TerminateProcess(h, 1);
      if (killed) WaitForSingleObject(h, Math.min(timeoutMs, 5000));
    } finally {
      CloseHandle(h);
    }
    if (!killed) {
      return {
        ok: false,
        code: 6,
        closed: false,
        unsaved_changes: true,
        reason: `TerminateProcess 失败，IDE (pid ${ide.pid}) 仍在运行`,
        instance: briefInstance(ide, idx),
      };
    }
    return {
      ok: true,
      code: 0,
      headline: 'IDE 实例已强制结束，未保存内容已丢弃',
      closed: true,
      forced: true,
      unsaved_changes: true,
      ...(gamesNote ? { note: gamesNote } : {}),
      instance: briefInstance(ide, idx),
    };
  }
  if (stopGamesFirst && games.length) {
    await stopGames({ instance, graceMs: 3000 });
  }
  if (!PostMessageW(ide.hwnd, WM_CLOSE, 0, null)) {
    return { ok: false, code: 3, reason: 'PostMessage(WM_CLOSE) 失败', instance: briefInstance(ide, idx) };
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(250);
    if (!IsWindow(ide.hwnd)) {
      return {
        ok: true,
        code: 0,
        headline: 'IDE 实例已退出',
        closed: true,
        unsaved_changes: dirty,
        ...(gamesNote ? { note: gamesNote } : {}),
        instance: briefInstance(ide, idx),
      };
    }
  }
  const hint = dirty === false
    ? '未检测到未保存修改，IDE 却没有退出，可能弹了其他对话框'
    : 'IDE 没有退出，大概率弹了其他对话框';
  return {
    ok: false,
    code: 6,
    closed: false,
    unsaved_changes: dirty,
    reason: `已投递 WM_CLOSE，但 ${timeoutMs}ms 内 IDE 未退出：${hint}`,
    ...(gamesNote ? { note: gamesNote } : {}),
    instance: briefInstance(ide, idx),
  };
}

// ---------- 核心：状态 / 触发 ----------

export function status() {
  const wins = findIdeWindows();
  const games = gamesRunning();
  const instances = wins.map((w, i) => ({
    ...briefInstance(w, i),
    project: projectInfo(w.pid),
    gmsave_sync: syncCapability(w.pid),
    run_menu: inspectMenus(w.hwnd),
  }));
  return { instances, games_running: games };
}

// 退出码：0 成功；1 IDE 窗口不存在；2 菜单项缺失/置灰；3 已触发但没等到游戏进程；
// 4 多实例歧义（需指定 instance）；5 同步被拒——IDE 有未应用的修改/冲突需人工处理，
// 未触发运行；6 同步顺延/失败/超时——工程状态未确认，未触发运行
export async function runGame(kind, timeoutMs = 30000, instance, prefile) {
  const wins = findIdeWindows();
  if (!wins.length) {
    return { ok: false, code: 1, reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' };
  }
  const r = resolveInstance(wins, instance);
  if (r.error) {
    return {
      ok: false,
      code: 4,
      reason: r.reason,
      instances: wins.map(briefInstance),
    };
  }
  const ide = r.target;

  // 半初始化的 IDE 内存既不能编译运行，也不能写回磁盘。sync 自己会重载并
  // 刷新报告，但"上次载入就失败了"这个状态必须在投递 sync 之前先看一眼：
  // 那种状态下运行只会编出一个残缺工程。
  {
    const pre = readLoadReport(ide.pid);
    const gate = loadReportGate(pre, '运行游戏');
    if (gate) return { ...gate, instance: briefInstance(ide, wins.indexOf(ide)) };
  }

  // 前置同步：GM8 编译的是 IDE 内存里的工程。外部刚改过磁盘文件的话，
  // 必须先经 GMSave 重载进内存，否则跑的是旧代码且不报任何错。
  // 通道不可用（没部署 GMSave/旧版本）时降级为警告继续跑——保持无 GMSave
  // 环境下的可用性，但把陈旧风险明说。
  let sync;
  const warn = [];
  try {
    sync = await syncProject(ide.pid, Math.min(20000, timeoutMs));
  } catch (e) {
    sync = { supported: false, reason: `同步调用异常：${e?.message ?? e}` };
  }
  if (!sync.supported) {
    warn.push(`GMSave 同步不可用（${sync.reason}）。游戏将按 IDE 内存中的工程现状运行：` +
      '如果刚在磁盘上改过工程文件，它们可能还没生效');
    sync = null;
  } else if (sync.applicable === false) {
    // .gmk 等原生二进制工程：同步本就不适用，正常运行
    warn.push(sync.detail_text);
    sync = { status: null, status_name: 'gmk-unsupported' };
  } else if (sync.status === 1 || sync.status === 2) {
    // 同步确认（reloaded / nothing-to-do），正常路径
  } else if (sync.status === 4) {
    return {
      ok: false,
      code: 5,
      reason: '同步被拒绝：IDE 里有需要人工处理的修改' +
        (sync.detail_text ? `（${sync.detail_text}）` : '') +
        '。为避免跑旧代码，本次未触发运行；该状态需要人工在 IDE 里处理（保存、关闭编辑器或解决冲突）',
      sync,
      instance: briefInstance(ide, wins.indexOf(ide)),
    };
  } else if (sync.status === 3) {
    return {
      ok: false,
      code: 6,
      reason: '同步顺延：' + (sync.detail_text ?? 'IDE 当前状态不允许重载') +
        '；稍后重试可能成功，反复出现表示 IDE 窗口有需要人工处理的状态',
      sync,
      instance: briefInstance(ide, wins.indexOf(ide)),
    };
  } else if (sync.status === 6) {
    // 合并流跑了但没重载：磁盘改动可能未生效，编出来的就是幽灵二进制。
    // 与 3 不同，这不是"稍后重试"能解决的——先把失败报给上层。
    return {
      ok: false,
      code: 9,
      reason: '同步失败：合并流已运行但工程未重载' +
        (sync.detail_text ? `（${sync.detail_text}）` : '（原因见 GMSave 日志 %TEMP%\\GMSave.log）') +
        '。为避免跑旧代码，本次未触发运行；这不是顺延，重试不会自愈，' +
        'detail 写明原因（基线缺失时需重做外部改动再运行）',
      sync,
      instance: briefInstance(ide, wins.indexOf(ide)),
    };
  } else if (sync.status === 5) {
    warn.push('GMSave 报告没有受监视的 .gm80 工程（未打开或已切换）：' +
      '游戏将按 IDE 内存现状运行，磁盘改动不会生效');
    sync = null;
  } else if (sync.timeout) {
    return {
      ok: false,
      code: 6,
      reason: '同步请求超时：' + sync.reason + '。未触发运行；重试或加大 timeout_ms 可能成功',
      sync,
      instance: briefInstance(ide, wins.indexOf(ide)),
    };
  } else {
    return {
      ok: false,
      code: 6,
      reason: '同步返回未知状态' + (sync.status_name ? ` ${sync.status_name}` : ''),
      sync,
      instance: briefInstance(ide, wins.indexOf(ide)),
    };
  }

  const menus = inspectMenus(ide.hwnd);
  if (!menus.ok) {
    return { ok: false, code: 2, reason: menus.reason, detail: menus };
  }
  const picked = pickRunDebug(menus.items);
  const item = picked ? picked[kind] : null;
  if (!item) {
    return { ok: false, code: 2, reason: '运行菜单里没匹配到目标菜单项', items: menus.items };
  }
  if (item.grayed) {
    return { ok: false, code: 2, reason: `菜单项(位置 ${item.index}, id ${item.id})当前置灰，多半没打开工程`, item };
  }

  // 落盘与清理都放在确认要跑之后：提前写而运行没跑起来，会留下陈旧文件影响
  // 下一次（含人工触发的）启动。PostMessage 失败路径回收 prefile；触发成功后
  // 留在原地——读不读、何时删是调用方与游戏的约定，即便编译超时后游戏才排队
  // 启动也能吃到。
  const proj = projectInfo(ide.pid);
  const workDir = proj.path && (proj.format === 'gm80' || proj.format === 'native')
    ? gameWorkingDir(proj.path, proj.format)
    : null;
  if (workDir) {
    for (const f of clearRunMarkers(workDir)) {
      warn.push(`旧 fatal 标记清理失败（${f.file}）：${f.error}；不影响本次运行`);
    }
  }
  const pf = resolvePrefile(proj, prefile, warn);
  if (pf.error) return { ok: false, code: 8, reason: pf.error };
  const prefileFile = pf.file;
  const prefileAuto = pf.auto;

  // 触发前记录该 IDE 自己的游戏进程，之后新出现的才算本次启动；
  // ppid 归因保证另一个 IDE（或其游戏）的变化不会被误判。
  const before = new Set(gamesRunning().filter((g) => g.ppid === ide.pid).map((g) => g.pid));
  // 编译运行阶段全程处于静默租约内：GMSave 在此期间遇到的提示一律抑制成记录，
  // 不弹模态窗（编译错误框是游戏进程弹的，不在租约覆盖范围，保持超时语义）。
  setQuiet(ide.pid, timeoutMs + 15000);
  if (!PostMessageW(ide.hwnd, WM_COMMAND, item.id, null)) {
    if (prefileFile) { try { fs.unlinkSync(prefileFile); } catch { /* 已不在=无事可做 */ } }
    return { ok: false, code: 3, reason: 'PostMessage 失败' };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(300);
    const fresh = gamesRunning().find((g) => g.ppid === ide.pid && !before.has(g.pid));
    if (fresh) {
      return {
        ok: true,
        code: 0,
        pid: fresh.pid,
        path: fresh.path,
        mode: kind,
        item_id: item.id,
        prefile: prefileFile ? { file: prefileFile } : undefined,
        prefile_auto: prefileAuto ? true : undefined,
        sync: sync ? { status: sync.status, status_name: sync.status_name } : null,
        warnings: warn.length ? warn : undefined,
        // 载入警告（缺字体/缺扩展包/坏引用）在运行成功时也要报出来：它们是
        // 工程数据问题，不是运行失败。
        loadReport: sync?.loadReport ?? undefined,
        instance: briefInstance(ide, wins.indexOf(ide)),
      };
    }
    if (!IsWindow(ide.hwnd)) {
      return { ok: false, code: 1, reason: '触发后 IDE 主窗口消失了' };
    }
  }
  return {
    ok: false,
    code: 3,
    reason: `已触发运行菜单项（id ${item.id}），但 ${timeoutMs}ms 内没等到新游戏进程；` +
      '大概率 IDE 弹了编译错误对话框等人工确认（汉化版为 GBK 弹窗），或工程编译超过超时',
    hint: 'IDE 里可能有弹窗等待人工处理；大工程需要更大的 timeout_ms；' +
      '游戏在超时后启动属于排队语义（IDE 的运行处理器要等上一个游戏退出）',
    instance: briefInstance(ide, wins.indexOf(ide)),
  };
}

// ---------- save_project：触发 IDE"保存工程" ----------

// IDE 进程是否有可见的模态对话框（#32770：MessageBox 系）。
function modalDialogOpen(pid) {
  for (let h = FindWindowExW(null, null, '#32770', null); h;
       h = FindWindowExW(null, h, '#32770', null)) {
    if (windowPid(h) === pid && IsWindowVisible(h)) return true;
  }
  return false;
}

// 在全部顶层子菜单里定位"文件 > 保存"的命令 ID。菜单项自绘无文本，不能按
// 名字找。首选直接扫已实证的保存命令 ID 0x10（高级模式文件菜单"保存"）；
// 找不到再退到结构签名——第一个含 POPUP 的顶层里 POPUP 之后的第一个非 SEP
// 项。POPUP 判定必须放在分隔符之前：文件菜单的"历史记录"POPUP 同时带
// MF_SEPARATOR|MF_POPUP（0xa10），先判分隔符会把它整个吃掉，签名就会落进
// 帮助菜单（其 POPUP 无分隔位），错触发"新闻"项。
export function pickSaveCommandId(hwnd) {
  const hmenu = GetMenu(hwnd);
  if (!hmenu) return null;
  const topCount = GetMenuItemCount(hmenu);
  for (let i = 0; i < topCount; i++) {
    const hsub = GetSubMenu(hmenu, i);
    if (!hsub) continue;
    const count = GetMenuItemCount(hsub);
    for (let j = 0; j < count; j++)
      if ((GetMenuItemID(hsub, j) >>> 0) === 0x10) return 0x10;
  }
  for (let i = 0; i < topCount; i++) {
    const hsub = GetSubMenu(hmenu, i);
    if (!hsub) continue;
    const count = GetMenuItemCount(hsub);
    let afterPopup = -1;
    let sawPopup = false;
    for (let j = 0; j < count; j++) {
      const id = GetMenuItemID(hsub, j) >>> 0;
      const st = GetMenuState(hsub, j, 0x400);
      if (st & 0x10) { sawPopup = true; afterPopup = -1; continue; }
      if (st & 0x800) continue; // separator
      if (sawPopup && afterPopup < 0) afterPopup = id;
    }
    if (sawPopup && afterPopup > 0 && afterPopup !== 0xffffffff) return afterPopup;
  }
  return null;
}

// GM8 标题的未保存标记："Name* - Game Maker"（GMSave 保存成功后会把它移除，
// 见 ide_hooks 标题修正）。星号位置随版本贴着名字或带空格，按"前段含 *"判。
function titleDirtyFlag(title) {
  const head = title.split(' - Game Maker')[0];
  return head.includes('*');
}

// 触发 IDE 的"保存工程"（等同 Ctrl+S / 文件 > 保存）：WM_COMMAND 直投保存
// 菜单项（Save1Click 无 dirty 检查，干净状态触发也会完整走一遍保存流程）。
// 完成信号 = 标题未保存标记消失（保存成功由 IDE/GMSave 移除）；本来干净时
// 触发后星号无变化，短等一轮确认窗口还活着即返回。
//
// 保存流程的模态提示（磁盘差异三选框、保存失败框等）一律不弹：先 sync 把磁盘
// 外部改动合并掉（从源头避免差异提示），再授静默租约；被抑制的提示由 GMSave
// 记进 uiSeq/uiKind，等待循环里发现 uiSeq 变化即按 code 5 结构化回报。
export async function saveProject(instance, timeoutMs = 60000) {
  const wins = findIdeWindows();
  if (!wins.length) {
    return { ok: false, code: 1, reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' };
  }
  const r = resolveInstance(wins, instance);
  if (r.error) {
    return { ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) };
  }
  const ide = r.target;
  const idx = wins.indexOf(ide);

  // 载入失败的 IDE 内存是半初始化的：保存会把它写回磁盘，保存末尾的陈旧
  // 资源清理还会删真实文件。这个闸门比"同步失败"更硬——不允许绕过。
  {
    const pre = readLoadReport(ide.pid);
    const gate = loadReportGate(pre, '保存工程');
    if (gate) return { ...gate, instance: briefInstance(ide, idx) };
  }

  // 前置同步：磁盘外部改动先合并进 IDE 内存，保存钩子就不会撞上"磁盘与内存
  // 不一致"的三选框。状态 1/2 视为已同步；其它状态（4/6/超时/通道不可用）
  // 不中止保存，原样放进结果的 pre_sync 字段供上层判断。
  let preSync;
  try {
    preSync = await syncProject(ide.pid, Math.min(20000, timeoutMs));
  } catch (e) {
    preSync = { supported: false, reason: `同步调用异常：${e?.message ?? e}` };
  }
  const synced = preSync.status === 1 || preSync.status === 2;

  // 提示框（保存冲突三选/错误框等，类名 #32770）打开期间再投保存命令，
  // 保存钩子会在对话框的消息循环里重入并叠出第二个一模一样的提示——实测
  // 连续三次触发叠了两个。租约只能抑制新提示，已有的仍须人工处理。
  if (modalDialogOpen(ide.pid)) {
    return {
      ok: false, code: 5,
      reason: 'IDE 有模态对话框处于打开状态（可能是保存冲突提示或错误框），' +
        '此时投保存命令会把保存流程重入并叠出新提示框',
      hint: '对话框处理掉之前保存不会完成',
      synced, pre_sync: preSync,
      instance: briefInstance(ide, idx),
    };
  }

  const id = pickSaveCommandId(ide.hwnd);
  if (id == null) {
    return {
      ok: false, code: 2,
      reason: '菜单结构里没定位到"文件 > 保存"（已知 id 与结构签名都未命中）',
      synced, pre_sync: preSync,
    };
  }

  setQuiet(ide.pid, timeoutMs + 15000);
  const preSyncUi = readQuietState(ide.pid);
  const title0 = windowTitle(ide.hwnd);
  const dirty0 = titleDirtyFlag(title0);
  // 等待循环与干净路径共用的抑制判定：uiSeq 相对投递前变化 = 保存流程中出现了
  // 需要人工决策的状态（已被 GMSave 抑制成记录），按 code 5 返回而不是干等超时。
  const suppressedResult = (ui) => ({
    ok: false,
    code: 5,
    suppressed: UI_KIND[ui.uiKind] || String(ui.uiKind),
    reason: 'IDE 在保存流程中抑制了一个模态提示（遇到了需要人工决策的状态），已按静默模式拒绝',
    hint: '外部改动先经 sync_project 合并，或该状态人工处理掉，保存才能完成',
    pre_sync: preSync,
    dirty_before: dirty0,
    item_id: id,
    synced,
    instance: briefInstance(ide, idx),
  });
  const quietUiChanged = () => {
    const ui = readQuietState(ide.pid);
    return ui && preSyncUi && ui.uiSeq !== preSyncUi.uiSeq ? ui : null;
  };

  const t0 = Date.now();
  if (!PostMessageW(ide.hwnd, WM_COMMAND, id, null)) {
    return { ok: false, code: 3, reason: 'PostMessage 失败', pre_sync: preSync };
  }

  if (!dirty0) {
    // 干净状态：保存流程照跑（重写 index/settings 等），但标题不动。
    // 给一个短等待窗口确认 IDE 没当场退出/弹框即可；窗口内被抑制的提示
    // 同样算失败（修掉"2 秒内弹框也报成功"的假成功）。
    await sleep(2000);
    if (!IsWindow(ide.hwnd)) {
      return { ok: false, code: 1, reason: '触发后 IDE 主窗口消失了', pre_sync: preSync };
    }
    const ui = quietUiChanged();
    if (ui) return suppressedResult(ui);
    return {
      ok: true, code: 0, dirty_before: false, saved_flag: false,
      headline: '已触发完整保存流程，标题本来就没有未保存标记',
      item_id: id, elapsed_ms: Date.now() - t0,
      synced, pre_sync: preSync,
      note: '标题无未保存标记（可能本来就没有修改）；已触发完整保存流程',
      instance: briefInstance(ide, idx),
    };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(300);
    if (!IsWindow(ide.hwnd)) {
      return { ok: false, code: 1, reason: '保存过程中 IDE 主窗口消失了', pre_sync: preSync };
    }
    const ui = quietUiChanged();
    if (ui) return suppressedResult(ui);
    if (!titleDirtyFlag(windowTitle(ide.hwnd))) {
      return {
        ok: true, code: 0, dirty_before: true, saved_flag: true,
        headline: '工程已保存，标题的未保存标记消失',
        item_id: id, elapsed_ms: Date.now() - t0,
        synced, pre_sync: preSync,
        instance: briefInstance(ide, idx),
      };
    }
  }
  return {
    ok: false, code: 3,
    reason: `已触发保存（id 0x${id.toString(16)}），但 ${timeoutMs}ms 内标题未保存标记未消失；` +
      '大概率 IDE 弹了保存冲突三选框或错误框等待人工确认，或保存超过超时（大工程需要更大的 timeout_ms）',
    dirty_before: true, item_id: id,
    synced, pre_sync: preSync,
    instance: briefInstance(ide, idx),
  };
}

// ---------- CLI ----------

function parseArgs(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--timeout' && args[i + 1]) {
      const v = Number(args[++i]);
      if (Number.isFinite(v) && v > 0) out.timeout = v;
    } else if (args[i] === '--instance' && args[i + 1]) {
      const raw = args[++i];
      out.instance = /^\d+$/.test(raw) ? Number(raw) : raw;
    } else if (args[i] === '--pid' && args[i + 1]) {
      const v = Number(args[++i]);
      if (Number.isInteger(v) && v > 0) out.pid = v;
    } else if (args[i] === '--grace' && args[i + 1]) {
      const v = Number(args[++i]);
      if (Number.isFinite(v) && v >= 0) out.grace = v;
    } else if (args[i] === '--prefile' && args[i + 1]) {
      const spec = args[++i];
      const eq = spec.indexOf('=');
      if (eq > 0) out.prefile = { file: spec.slice(0, eq), content: spec.slice(eq + 1) };
    } else if (args[i] === '--no-prefile') {
      out.prefile = false;
    } else if (args[i] === '--out' && args[i + 1]) {
      out.out = args[++i];
    } else if (args[i] === '--overwrite') {
      out.overwrite = true;
    } else if (args[i] === '--discard-unsaved') {
      out.discardUnsaved = true;
    }
  }
  return out;
}

async function cliMain(argv) {
  const cmd = argv[0];
  const opts = parseArgs(argv.slice(1));
  if (cmd === 'status') {
    console.log(JSON.stringify(status(), null, 2));
    return 0;
  }
  if (cmd === 'run' || cmd === 'debug') {
    const r = await runGame(cmd, opts.timeout ?? 30000, opts.instance, opts.prefile);
    console.log(JSON.stringify(r, null, 2));
    return r.code;
  }
  if (cmd === 'sync') {
    const wins = findIdeWindows();
    if (!wins.length) {
      console.log(JSON.stringify({ ok: false, code: 1, reason: '没找到任何 GM8 主窗口' }, null, 2));
      return 1;
    }
    const r = resolveInstance(wins, opts.instance);
    if (r.error) {
      console.log(JSON.stringify({ ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) }, null, 2));
      return 4;
    }
    const idx = wins.indexOf(r.target);
    const s = await syncProject(r.target.pid, opts.timeout ?? 20000);
    const out = { ...s, instance: briefInstance(r.target, idx) };
    console.log(JSON.stringify(out, null, 2));
    if (s.applicable === false) return 0; // .gmk 等原生工程：同步不适用=无事可做
    if (!s.supported) return 7;
    if (s.timeout) return 6;
    if (s.status === 1 || s.status === 2) return 0;
    if (s.status === 4) return 5;
    if (s.status === 6) return 8; // 合并流失败：非顺延，勿盲目重试
    return 6;
  }
  if (cmd === 'save') {
    const r = await saveProject(opts.instance, opts.timeout ?? 60000);
    console.log(JSON.stringify(r, null, 2));
    return r.ok ? 0 : (r.code ?? 3);
  }
  if (cmd === 'stop') {
    const r = await stopGames({ pid: opts.pid ?? null, instance: opts.instance, graceMs: opts.grace ?? 3000 });
    console.log(JSON.stringify(r, null, 2));
    return r.code;
  }
  if (cmd === 'project') {
    const wins = findIdeWindows();
    if (!wins.length) {
      console.log(JSON.stringify({ ok: false, code: 1, reason: '没找到任何 GM8 主窗口' }, null, 2));
      return 1;
    }
    const r = resolveInstance(wins, opts.instance);
    if (r.error) {
      console.log(JSON.stringify({ ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) }, null, 2));
      return 4;
    }
    const idx = wins.indexOf(r.target);
    const p = projectInfo(r.target.pid);
    console.log(JSON.stringify({ ...p, instance: briefInstance(r.target, idx) }, null, 2));
    return 0;
  }
  if (cmd === 'open') {
    const projPath = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
    const r = await openProject({ path: projPath, timeoutMs: opts.timeout ?? 30000 });
    console.log(JSON.stringify(r, null, 2));
    return r.code;
  }
  if (cmd === 'close') {
    const r = await closeIde({
      instance: opts.instance,
      timeoutMs: opts.timeout ?? 10000,
      discardUnsaved: !!opts.discardUnsaved,
    });
    console.log(JSON.stringify(r, null, 2));
    return r.code;
  }
  if (cmd === 'action') {
    const al = loadActionLibs();
    if (al.error) {
      console.error(al.error);
      return 1;
    }
    const q = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
    if (!q || argv.includes('--list')) {
      console.log(actionListText(al.libs));
      return 0;
    }
    const { matches, error } = queryActions(q);
    if (error) {
      console.error(error);
      return 1;
    }
    if (!matches.length) {
      console.error(`没找到动作：${q}`);
      return 1;
    }
    if (matches.length > 1) {
      console.log(`匹配到 ${matches.length} 条：`);
      for (const a of matches)
        console.log(`  ${a.id}「${a.desc || a.caption}」— ${a.lib_caption}（${a.lib_file}，kind=${a.kind}）`);
      return 0;
    }
    console.log(actionDetailText(matches[0]));
    return 0;
  }
  if (cmd === 'actions-md') {
    const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ACTIONS.md');
    console.log(`已生成 ${writeActionsMarkdown(out)}`);
    return 0;
  }
  if (cmd === 'gmspr-unpack') {
    const file = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
    if (!file) {
      console.error('用法: node server.mjs gmspr-unpack <文件.gmspr> [--out 目录] [--overwrite]');
      return 7;
    }
    try {
      console.log(JSON.stringify(unpackGmsprFile(file, opts.out, { overwrite: !!opts.overwrite }), null, 2));
      return 0;
    } catch (e) {
      console.error(e.message);
      return 1;
    }
  }
  if (cmd === 'gmspr-pack') {
    const dir = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
    if (!dir) {
      console.error('用法: node server.mjs gmspr-pack <精灵文件夹> [--out 文件.gmspr] [--overwrite]');
      return 7;
    }
    try {
      console.log(JSON.stringify(packGmsprDir(dir, opts.out, { overwrite: !!opts.overwrite }), null, 2));
      return 0;
    } catch (e) {
      console.error(e.message);
      return 1;
    }
  }
  if (cmd === 'mcp-selftest') {
    await mcpSelftest();
    return 0;
  }
  console.error('用法: node server.mjs status|project|sync|run|debug|stop|save|open <工程路径>|close|action <编号|名称>|actions-md|gmspr-unpack <文件.gmspr>|gmspr-pack <精灵文件夹> [--instance 序号|标题] [--timeout 毫秒] [--pid 进程号] [--grace 毫秒] [--prefile 相对路径=内容] [--no-prefile] [--out 路径] [--overwrite] [--discard-unsaved] | mcp-selftest\n' +
    '  run/debug 的 --prefile: 启动前把内容写入游戏工作目录下的该相对路径文件（通用机制，语义归调用方）\n' +
    '  run/debug 省略 --prefile: 游戏工作目录下有 Debug/MCP 目录时自动写 Debug/MCP/autoslot.txt（内容 0）应答选档弹窗\n' +
    '  run/debug 的 --no-prefile: 一个字节都不写，留给故意观察原生弹窗的场合\n' +
    '  gmspr-unpack/gmspr-pack 的 --out/--overwrite: 输出路径与覆盖已存在目标（默认输出到源旁边同名处）\n' +
    '  close 的 --discard-unsaved: IDE 有未保存修改时不再拒绝，直接结束进程（未保存内容丢失）\n' +
    '  sync 退出码: 0 已同步/无需同步; 5 需人工处理; 6 顺延/超时; 7 通道不可用; 8 合并流失败（非顺延，勿盲目重试）\n' +
    '  stop 退出码: 0 已停止/无游戏; 5 有进程未能停止; 7 pid 不是正在运行的游戏\n' +
    '  open 退出码: 0 已启动并载入; 1 启动失败/exe 找不到; 6 超时; 7 路径参数无效\n' +
    '  save 退出码: 0 已保存; 2 没定位到保存菜单项; 3 已触发但超时/PostMessage 失败; 5 保存被静默拒绝（有需要人工决策的提示被抑制）\n' +
    '  close 退出码: 0 已退出; 5 有未保存修改被拒绝（需 --discard-unsaved）; 6 超时未退出\n' +
    '  action 退出码: 0 查到; 1 没找到/解析失败; actions-md 重新生成 ACTIONS.md');
  return 64;
}

// ---------- MCP ----------

function toolResult(r) {
  const lines = [
    r.headline ??
      (r.ok ? `${r.mode} 已触发，游戏进程 PID ${r.pid}` : `失败（退出码 ${r.code}）：${r.reason}`),
  ];
  if (r.hint) lines.push(r.hint);
  if (r.suppressed) lines.push(`被抑制的提示：${r.suppressed}`);
  if (r.path) lines.push(`路径：${r.path}`);
  if (r.stopped?.length) {
    r.stopped.forEach((s) =>
      lines.push(`- PID ${s.pid}：${s.method}${s.reason ? `（${s.reason}）` : ''}`));
  }
  if (r.note) lines.push(r.note);
  if (r.sync && r.sync.status_name) {
    lines.push(`工程同步：${SYNC_STATUS_ZH[r.sync.status] ?? r.sync.status_name}${r.sync.detail_text ? `（${r.sync.detail_text}）` : ''}`);
  }
  if (r.warnings?.length) r.warnings.forEach((w) => lines.push(`警告：${w}`));
  if (r.instance) lines.push(`目标 IDE：#${r.instance.index} (pid ${r.instance.pid}) ${r.instance.title}`);
  return {
    content: [{ type: 'text', text: lines.join('\n') + '\n```json\n' + JSON.stringify(r, null, 2) + '\n```' }],
    isError: !r.ok,
  };
}

async function mcpMain() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { z } = await import('zod');

  const server = new McpServer({ name: 'gm8', version: '0.10.0' }, {
    instructions:
      '多实例并存时用 instance 指定目标（1 基序号或窗口标题子串），只开一个时可省略。' +
      '典型顺序：status → 改盘 → run_game/run_debug（内置前置同步）→ read_dialog 查编译错误 → stop_game/close_ide 收尾。',
  });
  const commonSchema = {
    instance: z
      .union([z.number().int().min(1), z.string().min(1)])
      .optional()
      .describe('目标 IDE 实例：status 列表里的 1 基序号，或窗口标题（工程名）子串。只开一个时可省略，多个并存时需要指定'),
    timeout_ms: z
      .number()
      .int()
      .min(5000)
      .max(300000)
      .optional()
      .describe('等待上限，毫秒，默认 30000；中型工程编译约需 14 秒'),
  };

  // 仅 run_game/run_debug 使用：启动前落盘一个文件，语义由调用方与游戏约定
  const runSchema = {
    ...commonSchema,
    prefile: z
      .union([
        z.literal(false),
        z.object({
          file: z.string().min(1).describe('相对游戏工作目录的路径，/ 或 \\ 均可，禁绝对路径与 ..'),
          content: z.string().describe('写入的全文；GM8 按 ANSI(GBK) 读文本文件，内容用 ASCII'),
        }),
      ])
      .optional()
      .describe('启动前把 content 写入游戏工作目录下的 file：触发成功才留盘，失败则回收。省略时若有 Debug/MCP 目录会自动写 autoslot.txt 应答选档弹窗；传 false 不写'),
  };

  server.registerTool(
    'status',
    {
      title: 'GM8 IDE 状态',
      description:
        `探测全部 GM8 IDE 实例，返回序号、pid、标题、运行菜单项状态，以及各实例启动的游戏进程。
gmsave_sync：no-watcher / no-channel / ready / ready+quiet（支持静默模式）/ ready+quiet+load-report（同时支持读取载入警告与错误）。`,
    },
    async () => {
      const r = status();
      return {
        content: [{ type: 'text', text: '```json\n' + JSON.stringify(r, null, 2) + '\n```' }],
      };
    },
  );

  server.registerTool(
    'sync_project',
    {
      title: '同步 GM8 工程（外部改动重载）',
      description:
        `让 GMSave 立即把磁盘上的 .gm80 改动重载进 IDE 内存，跳过"回到前台才处理"的默认门控。
run_game / run_debug 已内置前置同步，本工具用于单独确认。
遇到需要弹窗的状态时拒绝并回报，不弹任何模态窗。`,
      inputSchema: commonSchema,
    },
    async ({ instance, timeout_ms }) => {
      const wins = findIdeWindows();
      if (!wins.length) {
        return toolResult({ ok: false, code: 1, reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' });
      }
      const r = resolveInstance(wins, instance);
      if (r.error) {
        return toolResult({ ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) });
      }
      const ide = r.target;
      const idx = wins.indexOf(ide);
      const s = await syncProject(ide.pid, timeout_ms ?? 20000);
      if (s.applicable === false) {
        return {
          content: [{
            type: 'text',
            text: `同步不适用（无需处理）：${s.detail_text}\n\`\`\`json\n` +
              JSON.stringify({ ...s, instance: briefInstance(ide, idx) }, null, 2) + '\n```',
          }],
        };
      }
      if (!s.supported) {
        return toolResult({ ok: false, code: 7, reason: s.reason, instance: briefInstance(ide, idx) });
      }
      if (s.timeout) {
        return toolResult({ ok: false, code: 6, reason: s.reason, sync: s, instance: briefInstance(ide, idx) });
      }
      const name = s.status_name;
      const ok = s.status === 1 || s.status === 2;
      const text = s.detail_text ? `（${s.detail_text}）` : '';
      const lines = [
        `工程同步${ok ? '完成' : '未完成'}：${SYNC_STATUS_ZH[s.status] ?? name}${text}`,
        ...(s.status === 4
          ? ['这是无人值守拒绝：IDE 里有需要人工处理的状态（保存、关闭编辑器或解决冲突）']
          : []),
        ...(s.status === 3 ? ['稍后重试可能成功；反复出现表示 IDE 窗口有需要人工处理的状态'] : []),
        ...(s.status === 6
          ? ['合并流已运行但工程未重载，磁盘改动可能未生效；这不是顺延，重试不会自愈。' +
             'detail 写明原因，基线缺失时需要重做外部改动再同步']
          : []),
        `目标 IDE：#${idx + 1} (pid ${ide.pid}) ${ide.title}`,
      ];
      return {
        content: [{
          type: 'text',
          text: lines.join('\n') + '\n```json\n' + JSON.stringify({ ...s, instance: briefInstance(ide, idx) }, null, 2) + '\n```',
        }],
        isError: !ok,
      };
    },
  );

  server.registerTool(
    'open_project',
    {
      title: '打开 GM8 工程（新 IDE 实例）',
      description:
        `新开一个 GM8 IDE 进程并打开工程，等同双击关联文件。path 支持 .gmk/.gm6/.gmd、.gm80 元数据或工程文件夹。
返回 pid 与工程信息，GM80_ProjectPath 出现表示载入完成；进程 detached，MCP 退出不影响它。`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('工程路径：.gmk/.gm6/.gmd 文件，.gm80 元数据文件，或 .gm80 工程文件夹'),
        timeout_ms: z
          .number()
          .int()
          .min(5000)
          .max(120000)
          .optional()
          .describe('等待新 IDE 启动并载入工程的超时，毫秒；默认 30000，大工程可调大'),
      },
    },
    async ({ path: p, timeout_ms }) => toolResult(await openProject({ path: p, timeoutMs: timeout_ms ?? 30000 })),
  );

  server.registerTool(
    'close_ide',
    {
      title: '关闭 GM8 IDE 实例',
      description:
        `请求 IDE 退出，等同点 X（WM_CLOSE）。
有未保存修改时直接拒绝（退出码 5），不投 WM_CLOSE，避免 GM 弹保存确认框；discard_unsaved:true 强制结束。
超时未退出（退出码 6）表示弹出了其他对话框。IDE 关闭不停止它启动的游戏。`,
      inputSchema: {
        instance: commonSchema.instance,
        timeout_ms: z
          .number()
          .int()
          .min(2000)
          .max(120000)
          .optional()
          .describe('等待 IDE 退出的超时，毫秒，默认 10000'),
        stop_games: z
          .boolean()
          .optional()
          .describe('关闭前先停止该 IDE 启动的全部游戏进程；默认 false，游戏继续运行'),
        discard_unsaved: z
          .boolean()
          .optional()
          .describe('有未保存修改时仍强制结束 IDE 进程，未保存内容会丢失；默认 false'),
      },
    },
    async ({ instance, timeout_ms, stop_games, discard_unsaved }) =>
      toolResult(await closeIde({
        instance,
        timeoutMs: timeout_ms ?? 10000,
        stopGames: stop_games ?? false,
        discardUnsaved: discard_unsaved ?? false,
      })),
  );

  server.registerTool(
    'get_project',
    {
      title: '获取 GM8 当前工程',
      description:
        `返回 IDE 当前工程的 path 与 format：gm80 = 可直接编辑的文本工程，native = 原生二进制，外部编辑与同步均不适用。
folder 为工程目录。status 也带同样信息。`,
      inputSchema: { instance: commonSchema.instance },
    },
    async ({ instance }) => {
      const wins = findIdeWindows();
      if (!wins.length) {
        return toolResult({ ok: false, code: 1, reason: '没找到任何 GameMaker 8.0 主窗口（TMainForm）：IDE 未运行' });
      }
      const r = resolveInstance(wins, instance);
      if (r.error) {
        return toolResult({ ok: false, code: 4, reason: r.reason, instances: wins.map(briefInstance) });
      }
      const ide = r.target;
      const idx = wins.indexOf(ide);
      const p = projectInfo(ide.pid);
      const lines = [
        p.path
          ? `当前工程：${p.path}\n格式：${p.format}（${p.format === 'gm80' ? 'GMSave 文本工程，可直接编辑文件 + sync_project 同步' : p.format === 'native' ? '原生二进制 .gmk 等，外部文件编辑与同步不适用' : '未知格式'})\n工程目录：${p.folder ?? '—'}`
          : `该 IDE 没有打开工程${p.reason ? `（${p.reason}）` : ''}`,
        `目标 IDE：#${idx + 1} (pid ${ide.pid}) ${ide.title}`,
      ];
      return {
        content: [{ type: 'text', text: lines.join('\n') + '\n```json\n' + JSON.stringify({ ...p, instance: briefInstance(ide, idx) }, null, 2) + '\n```' }],
      };
    },
  );

  server.registerTool(
    'action_info',
    {
      title: '查询 GM8 D&D 动作',
      description:
        `查 GM8 拖放动作（D&D Action），数据与 IDE 调色板同源。
传编号查单个动作，传名称子串搜索，都不传列出全部索引。返回参数表与可粘贴进 .gml 事件段的 YYD ACTION 模板块。`,
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('动作编号（"603"）或名称/英文标签子串（"执行代码"/"注释"/"action_create_object"）'),
        list: z.boolean().optional().describe('true 列出全部动作索引，忽略 query'),
      },
    },
    async ({ query, list }) => {
      const al = loadActionLibs();
      if (al.error) return toolResult({ ok: false, code: 1, reason: al.error });
      if (list || !query) return { content: [{ type: 'text', text: actionListText(al.libs) }] };
      const { matches, error } = queryActions(query);
      if (error) return toolResult({ ok: false, code: 1, reason: error });
      if (!matches.length)
        return toolResult({ ok: false, code: 1, reason: `没找到动作：${query}（可传 list=true 看全部索引）` });
      if (matches.length > 1) {
        const lines = [`匹配到 ${matches.length} 条（用编号或更具体的名称缩小范围）：`];
        for (const a of matches)
          lines.push(`  ${a.id}「${a.desc || a.caption}」— ${a.lib_caption}（${a.lib_file}，kind=${a.kind}）`);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      }
      return { content: [{ type: 'text', text: actionDetailText(matches[0]) }] };
    },
  );

  server.registerTool(
    'stop_game',
    {
      title: '停止 GM8 游戏',
      description:
        `关闭 IDE 启动的游戏进程：先投 WM_CLOSE，宽限 grace_ms 后仍存活才强杀。
按 ppid 归因，也可用 pid 只关指定进程。无游戏在跑时是成功无操作。`,
      inputSchema: {
        instance: commonSchema.instance,
        pid: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('只停止这个进程号的游戏（status 输出里的游戏 PID）；给了 pid 就忽略 instance'),
        grace_ms: z
          .number()
          .int()
          .min(0)
          .max(30000)
          .optional()
          .describe('WM_CLOSE 后等待游戏自行退出的毫秒数，默认 3000；到点仍存活才强杀'),
      },
    },
    async ({ instance, pid, grace_ms }) =>
      toolResult(await stopGames({ pid: pid ?? null, instance, graceMs: grace_ms ?? 3000 })),
  );

  server.registerTool(
    'run_game',
    {
      title: '运行 GM8 游戏',
      description:
        `触发"正常运行"（等同 F5）：先把磁盘改动同步进 IDE 内存，再投 WM_COMMAND 编译运行，MCP 通道不弹模态窗。
成功返回游戏 PID。退出码：5 需人工处理未应用修改，6 同步顺延或超时，3 已触发但超时（多半是编译错误框），8 prefile 落盘失败。
prefile 省略时自动写 Debug/MCP/autoslot.txt 应答选档弹窗；传 false 关闭该行为。`,
      inputSchema: runSchema,
    },
    async ({ instance, timeout_ms, prefile }) =>
      toolResult(await runGame('run', timeout_ms ?? 30000, instance, prefile)),
  );

  server.registerTool(
    'run_debug',
    {
      title: '调试运行 GM8 游戏',
      description:
        `触发"调试运行"（等同 F6），带调试器启动。其余与 run_game 相同：前置同步、静默模式、prefile、退出码 5/6。`,
      inputSchema: runSchema,
    },
    async ({ instance, timeout_ms, prefile }) =>
      toolResult(await runGame('debug', timeout_ms ?? 30000, instance, prefile)),
  );

  server.registerTool(
    'save_project',
    {
      title: '保存 GM8 工程',
      description:
        `触发"保存工程"（等同 Ctrl+S），IDE 在后台也能保存。保存前自动 sync_project 合并磁盘改动。
完成判定是标题的未保存标记消失。退出码：2 没定位到保存项，3 超时或投递失败，5 IDE 有模态框或流程中抑制了提示（带 suppressed）。`,
      inputSchema: commonSchema,
    },
    async ({ instance, timeout_ms }) => toolResult(await saveProject(instance, timeout_ms ?? 60000)),
  );

  server.registerTool(
    'read_dialog',
    {
      title: '读取 GM8 弹窗文本',
      description:
        `读取 IDE 及其游戏进程下的可见弹窗，返回每个弹窗的子控件：类名、文本、矩形、可见性。
覆盖 TErrorForm（编译与运行错误框，正文可全文抓取）、TMessageForm（Delphi 消息框，正文只有截图能看）、#32770（标准对话框）。
只读，不点任何按钮；没有弹窗时返回 count:0。`,
      inputSchema: {
        instance: commonSchema.instance,
        class_name: z
          .string()
          .min(1)
          .optional()
          .describe('目标窗口类名，逗号分隔可传多个；默认 "TErrorForm,TMessageForm,#32770"'),
      },
    },
    async ({ instance, class_name }) => toolResult(readDialogs(instance, class_name)),
  );

  server.registerTool(
    'gmspr_unpack',
    {
      title: 'gmspr 解包为精灵文件夹',
      description:
        `把 .gmspr 解包为 .gm80 精灵文件夹（0.png、1.png… 加 sprite.txt），可直接拷进工程 sprites/ 作为素材。
返回尺寸、帧数、原点、碰撞形状。不需要 IDE 在跑。`,
      inputSchema: {
        file: z.string().min(1).describe('gmspr 文件路径'),
        out_dir: z
          .string()
          .optional()
          .describe('输出文件夹；默认在源文件旁创建同名文件夹'),
        overwrite: z
          .boolean()
          .optional()
          .describe('目标文件夹已存在且非空时覆盖写入；默认 false，报错拒绝'),
      },
    },
    async ({ file, out_dir, overwrite }) => {
      try {
        const r = unpackGmsprFile(file, out_dir, { overwrite: overwrite ?? false });
        return {
          content: [{
            type: 'text',
            text: `OK：已解包 ${r.frames} 帧（${r.width}×${r.height}）到 ${r.dir}\n` +
              '```json\n' + JSON.stringify(r, null, 2) + '\n```',
          }],
        };
      } catch (e) {
        return toolResult({ ok: false, code: 1, reason: e.message });
      }
    },
  );

  server.registerTool(
    'gmspr_pack',
    {
      title: '精灵文件夹打包为 gmspr',
      description:
        `把精灵文件夹（sprite.txt 加 N.png）打包为 .gmspr，供运行时 sprite_add_sprite / pic_load 加载。
帧按数字序取；frames 键与帧文件数、全帧尺寸不符时报错，编号不连续时从 0 重排并警告。`,
      inputSchema: {
        dir: z.string().min(1).describe('精灵文件夹，含 sprite.txt 与 N.png'),
        out_file: z
          .string()
          .optional()
          .describe('输出 gmspr 路径；默认在文件夹旁产出 <文件夹名>.gmspr'),
        overwrite: z
          .boolean()
          .optional()
          .describe('目标文件已存在时覆盖；默认 false，报错拒绝'),
      },
    },
    async ({ dir, out_file, overwrite }) => {
      try {
        const r = packGmsprDir(dir, out_file, { overwrite: overwrite ?? false });
        return {
          content: [{
            type: 'text',
            text: `OK：已打包 ${r.frames} 帧（${r.width}×${r.height}）到 ${r.file}\n` +
              '```json\n' + JSON.stringify(r, null, 2) + '\n```',
          }],
        };
      } catch (e) {
        return toolResult({ ok: false, code: 1, reason: e.message });
      }
    },
  );

  await server.connect(new StdioServerTransport());
}

/** 校验 MCP 依赖与工具注册可用，不启动传输；CLI 冒烟测试用 */
async function mcpSelftest() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { z } = await import('zod');
  const server = new McpServer({ name: 'gm8-selftest', version: '0.0.0' });
  server.registerTool('noop', { inputSchema: { x: z.number().optional() } }, async () => ({ content: [] }));
  console.error('mcp-selftest OK');
}

// ---------- 入口 ----------

const argv = process.argv.slice(2);
if (argv.length > 0) {
  process.exitCode = await cliMain(argv);
} else {
  await mcpMain();
}
