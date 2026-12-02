/**
 * src/logParser.js
 *
 * Claude Code가 로컬에 남기는 세션 로그(JSONL)를 읽어 누적 토큰 사용량을 계산한다.
 * Windows 경로: %USERPROFILE%\.claude\projects\**\*.jsonl
 *
 * 스키마 검증 완료 (실제 jsonl 파일 대조):
 * entry.message.usage.{input_tokens, output_tokens,
 * cache_creation_input_tokens, cache_read_input_tokens} 필드명은 맞음.
 * 단, 같은 assistant 메시지(message.id 동일)가 thinking/text/tool_use 블록별로
 * 여러 줄에 나뉘어 로깅되면서 동일한 usage가 반복 등장하므로, dedup은 반드시
 * message.id 기준으로 해야 함 (entry.uuid는 줄마다 고유해 dedup 키로 못 씀).
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

function getClaudeProjectsDir() {
  return path.join(os.homedir(), ".claude", "projects");
}

// dirents 중 디렉토리만 안전하게 나열 (권한 문제 등으로 readdirSync가 실패해도 죽지 않게)
function safeListDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
}

// 설치된 WSL 배포판 이름 목록. 실측 확인: \\wsl.localhost\ 루트 자체는
// 디렉토리 나열이 안 되지만(Get-ChildItem도 "경로가 없음" 에러),
// \\wsl.localhost\<배포판명>\ 처럼 이름을 정확히 지정하면 바로 접근된다.
// 그래서 루트를 훑는 대신 `wsl.exe -l -q`로 배포판 이름을 직접 물어본다.
function listWslDistros() {
  try {
    // wsl.exe는 리다이렉션될 때 UTF-16LE로 출력하는 경우가 많아 그대로 두면
    // 글자 사이에 null byte가 섞여 보임 — utf16le로 디코딩 후 남은 제어문자 제거.
    const out = execFileSync("wsl.exe", ["-l", "-q"], { encoding: "utf16le" });
    return out
      .split(/\r?\n/)
      .map((s) => s.replace(/[\u0000\uFEFF]/g, "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Windows에서 트레이 앱을 띄우되 실제 코딩은 WSL에서 하는 경우를 위해,
 * 설치된 모든 배포판 × 모든 유저 홈을 훑어서 .claude/projects가 있는 경로를
 * 전부 찾는다. 배포판/사용자명을 하드코딩하지 않으므로 다른 사람이 클론해도
 * 자기 WSL 환경에 맞게 자동으로 잡힘.
 */
function findWslClaudeProjectDirs() {
  const dirs = [];
  for (const distro of listWslDistros()) {
    let homeDir = path.join("\\\\wsl.localhost\\", distro, "home");
    let users = safeListDirs(homeDir);
    if (users.length === 0) {
      // 구버전 별칭으로도 한 번 더 시도
      homeDir = path.join("\\\\wsl$\\", distro, "home");
      users = safeListDirs(homeDir);
    }
    for (const user of users) {
      const projectsDir = path.join(homeDir, user.name, ".claude", "projects");
      if (fs.existsSync(projectsDir)) dirs.push(projectsDir);
    }
  }
  return dirs;
}

function getClaudeProjectsDirs() {
  const dirs = [getClaudeProjectsDir()];
  if (process.platform === "win32") {
    dirs.push(...findWslClaudeProjectDirs());
  }
  return dirs;
}

// 디렉토리 재귀 순회하며 .jsonl 파일 목록 수집
function findJsonlFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findJsonlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      results.push(full);
    }
  }
  return results;
}

// 한 줄(JSON) 에서 토큰 사용량 추출 — 추정 구조, 검증 필요
function extractUsage(entry) {
  // 흔히 관찰되는 형태: assistant 메시지 안에 usage 객체
  const usage = entry?.message?.usage;
  if (!usage) return null;

  const input = usage.input_tokens || 0;
  const output = usage.output_tokens || 0;
  const cacheCreate = usage.cache_creation_input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;

  return {
    // message.id가 dedup 키여야 함: 같은 assistant 메시지가 thinking/text/tool_use
    // 블록별로 여러 JSONL 줄에 나뉘어 로깅되면서 동일한 usage가 반복 등장한다
    // (entry.uuid는 줄마다 항상 고유해서 그걸 우선하면 dedup이 전혀 동작하지 않음 —
    // 실측 결과 최대 2배 과다 집계됨).
    messageId: entry.message?.id || entry.uuid || null,
    total: input + output + cacheCreate + cacheRead,
    timestamp: entry.timestamp || null,
  };
}

// cutoffIso가 주어지면 그 시각(entry.timestamp) 이후 항목은 집계에서 빼고 셈 —
// "그 시점까지 누적 총량"을 과거 시점 기준으로 재구성할 때 씀(보관함 진행률 복구용).
function parseJsonlFile(filePath, seenMessageIds, cutoffIso) {
  let fileTotal = 0;
  const raw = fs.readFileSync(filePath, "utf-8");
  const lines = raw.split("\n").filter(Boolean);

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // 손상된 줄은 스킵
    }

    const usage = extractUsage(entry);
    if (!usage) continue;
    // ISO 8601 문자열은 자릿수가 고정이라 문자열 비교로도 시간 순서 비교가 맞음.
    if (cutoffIso && (!usage.timestamp || usage.timestamp > cutoffIso)) continue;

    // 메시지 id로 중복 제거 (같은 메시지가 여러 로그에 재등장하는 경우 대비)
    if (usage.messageId) {
      if (seenMessageIds.has(usage.messageId)) continue;
      seenMessageIds.add(usage.messageId);
    }

    fileTotal += usage.total;
  }

  return fileTotal;
}

function computeTotalTokens(cutoffIso) {
  const seenMessageIds = new Set();
  let total = 0;

  for (const dir of getClaudeProjectsDirs()) {
    const files = findJsonlFiles(dir);
    for (const file of files) {
      try {
        total += parseJsonlFile(file, seenMessageIds, cutoffIso);
      } catch (err) {
        console.error(`Failed to parse log: ${file}`, err.message);
      }
    }
  }
  return total;
}

/**
 * 파일별 토큰 합계(Map: 경로 → 토큰). 같은 message.id가 여러 파일에 있으면 "가장 최근에
 * 수정된 파일" 쪽에 귀속시킨다 — Claude Code는 오래된(mtime 기준) 로그부터 지우니까,
 * 이렇게 해야 옛 파일이 지워질 때 그 파일에 걸려있던 중복 메시지가 남은 파일로 옮겨가며
 * 두 번 세어지는 일이 없다. scannedRoots: 이번에 실제로 열어본 루트 디렉터리 목록.
 */
function scanFileTotals() {
  const seenMessageIds = new Set();
  const files = [];
  const scannedRoots = [];
  for (const dir of getClaudeProjectsDirs()) {
    if (!fs.existsSync(dir)) continue;
    scannedRoots.push(dir);
    for (const file of findJsonlFiles(dir)) {
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {}
      files.push({ file, mtime });
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const totals = new Map();
  const unreadable = new Set();
  for (const { file } of files) {
    try {
      totals.set(file, parseJsonlFile(file, seenMessageIds, null));
    } catch (err) {
      unreadable.add(file);
      console.error(`Failed to parse log: ${file}`, err.message);
    }
  }
  return { totals, unreadable, scannedRoots };
}

/**
 * 전체 누적 토큰 계산.
 * 1차 MVP는 "전체 누적" 기준으로 성장시킴 (원본처럼 5시간/주간 블록 구분은 안 함).
 *
 * ledger({ files: {경로: 토큰}, archived, high })를 주면 "절대 줄지 않는" 누적치를 돌려준다.
 * 로그를 그냥 매번 합산만 하면, Claude Code가 오래된 세션 로그를 정리(cleanupPeriodDays,
 * 기본 30일)하거나 사용자가 지울 때 누적치가 확 줄어든다 — 그러면 hatchedAtTotal 같은
 * 기준점이 현재 누적치보다 커져서 경험치가 음수로 뜨는 버그가 실제로 났음(라프라스:
 * 기준점 5.7억인데 로그 합계가 1.5억으로 줄어 있었음). 그래서 사라진 파일의 마지막 합계는
 * archived로 옮겨 계속 세고, 루트 자체가 안 보이는 경우(WSL이 아직 안 떠서 \\wsl$ 접근
 * 불가 등)나 일시적으로 못 읽은 파일은 "삭제"가 아니라 "잠깐 안 보임"으로 보고 마지막
 * 기록값을 그대로 유지한다(그걸 archived로 보내면 다시 보일 때 두 번 세어짐).
 * 마지막으로 high로 단조 증가를 한 번 더 보장(누적치가 줄면 모든 기준점 계산이 깨지므로).
 * ledger는 제자리에서 갱신되니 호출부가 state에 넣어 저장하면 된다.
 */
function getTotalTokens(ledger) {
  const { totals, unreadable, scannedRoots } = scanFileTotals();
  if (!ledger) return [...totals.values()].reduce((a, b) => a + b, 0);

  ledger.files ??= {};
  ledger.archived ??= 0;
  ledger.high ??= 0;

  const nextFiles = {};
  for (const [file, total] of totals) nextFiles[file] = total;
  for (const [file, recorded] of Object.entries(ledger.files)) {
    if (file in nextFiles) continue;
    const rootScanned = scannedRoots.some((root) => file.startsWith(root));
    if (!rootScanned || unreadable.has(file) || fs.existsSync(file)) {
      nextFiles[file] = recorded; // 잠깐 안 보이는 것 — 기록값 유지
    } else {
      ledger.archived += recorded; // 실제로 삭제됨 — 그동안 센 토큰은 보존
    }
  }
  ledger.files = nextFiles;

  const total = ledger.archived + Object.values(nextFiles).reduce((a, b) => a + b, 0);
  ledger.high = Math.max(ledger.high, total);
  return ledger.high;
}

// cutoffIso(ISO 8601) 시점까지 누적됐던 총 토큰을 과거 로그에서 재구성.
// 보관함에 넣을 당시의 "그 순간의 누적치"를 나중에라도 다시 계산할 수 있게(예:
// frozenProgress 필드 자체가 없던 옛 저장분을 0으로 날리지 않고 복구하는 용도).
function getTotalTokensAsOf(cutoffIso) {
  return computeTotalTokens(cutoffIso);
}

module.exports = {
  getTotalTokens,
  getTotalTokensAsOf,
  getClaudeProjectsDir,
  getClaudeProjectsDirs,
  findJsonlFiles,
  extractUsage,
};
