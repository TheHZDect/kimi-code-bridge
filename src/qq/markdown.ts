const ZWSP = "\u200b";

/** QQ 原生 Markdown 子集清洗：代码块转四空格缩进、表格转行文本、去掉行内反引号、强制换行 */
export function sanitizeQqMarkdown(text: string): string {
  let out = text.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_m, body: string) => {
    const trimmed = body.replace(/\n$/, "");
    return trimmed
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
  });

  const lines: string[] = [];
  for (const line of out.split("\n")) {
    const trimmed = line.trim();
    if (/^\|?[\s:|-]+\|[\s:|-]+$/.test(trimmed) && trimmed.includes("-")) continue;
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1) {
      const cells = trimmed
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean);
      lines.push(cells.join(" | "));
    } else {
      lines.push(line);
    }
  }
  out = lines.join("\n");

  out = out.replace(/`([^`\n]+)`/g, "$1");
  out = out
    .split("\n")
    .map((line, i, arr) => (i < arr.length - 1 && line && !line.endsWith(ZWSP) ? line + ZWSP : line))
    .join("\n");
  return out;
}

/** QQ 对未备案域名链接报 304003 时的兜底：去协议头、点号改 [. ]（不带空格） */
export function defangUrls(text: string): string {
  return text.replace(/(https?:\/\/)(\S+)/g, (_m, _scheme: string, rest: string) => rest.replace(/\./g, "[.]"));
}
