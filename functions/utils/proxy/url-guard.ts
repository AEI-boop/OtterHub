/**
 * 验证 URL 是否合法
 * 防止 SSRF 攻击，阻止访问内网地址和非法协议。
 * 注意：safeFetch 会在每一跳重定向后重新调用本函数。
 */
export function isValidUrl(urlString: string): boolean {
  try {
    const url = new URL(urlString);

    // 只允许 http 和 https 协议
    if (!["http:", "https:"].includes(url.protocol)) {
      return false;
    }

    const hostname = url.hostname.toLowerCase().replace(/\.+$/, "");
    if (!hostname) return false;

    // 阻止 localhost 及常见本地别名
    if (
      [
        "localhost",
        "localhost.localdomain",
        "ip6-localhost",
        "ip6-loopback",
        "metadata.google.internal",
      ].includes(hostname)
    ) {
      return false;
    }

    // 阻止本地/内网域名
    if (
      hostname.endsWith(".local") ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".home.arpa")
    ) {
      return false;
    }

    // IPv6 字面量（URL.hostname 带方括号）
    if (hostname.startsWith("[") && hostname.endsWith("]")) {
      return !isBlockedIpv6(hostname.slice(1, -1));
    }

    // IPv4 字面量
    const ipv4 = parseIpv4(hostname);
    if (ipv4) {
      return !isBlockedIpv4(ipv4);
    }

    // 其余主机名必须包含点号，避免单标签内网主机名
    if (!hostname.includes(".")) return false;

    return true;
  } catch (e) {
    return false;
  }
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function isBlockedIpv4(ip: [number, number, number, number]): boolean {
  const [a, b, c] = ip;
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 CGNAT
    a === 127 || // 127.0.0.0/8
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 192 && b === 0 && c === 0) || // 192.0.0.0/24
    (a === 192 && b === 0 && c === 2) || // 192.0.2.0/24 TEST-NET-1
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15 benchmark
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 TEST-NET-3
    a >= 224 // 组播与保留地址
  );
}

function isBlockedIpv6(ip: string): boolean {
  const h = ip.toLowerCase();

  // 未指定 / 回环
  if (h === "::" || h === "::1" || /^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(h)) {
    return true;
  }

  // IPv4 映射地址（::ffff:7f00:1 或 ::ffff:127.0.0.1）
  const mapped = h.match(/^::ffff:(.+)$/);
  if (mapped) {
    const tail = mapped[1];
    const dotted = parseIpv4(tail);
    if (dotted) return isBlockedIpv4(dotted);
    const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isBlockedIpv4([
        (hi >> 8) & 0xff,
        hi & 0xff,
        (lo >> 8) & 0xff,
        lo & 0xff,
      ]);
    }
    return true;
  }

  // ULA fc00::/7（首段 fc00–fdff）
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
  // link-local fe80::/10（首段 fe80–febf）
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  // site-local fec0::/10（首段 fec0–feff，已废弃但仍可能指向内网/实验环境）
  if (/^fe[c-f][0-9a-f]:/.test(h)) return true;
  // 组播 ff00::/8（首段 ff00–ffff）
  if (/^ff[0-9a-f]{2}:/.test(h)) return true;
  // IPv4-compatible / 其余 ::/96 保留地址（:: 与 ::1 已在上面拦截）
  if (h.startsWith("::")) return true;
  // 6to4 2002::/16 可内嵌 IPv4
  if (/^2002:/.test(h)) return true;
  // Teredo 2001:0::/32 可内嵌 IPv4
  if (/^2001:0:/.test(h)) return true;
  // NAT64 64:ff9b::/96 及本地 NAT64 64:ff9b:1::/48
  if (/^64:ff9b:/.test(h)) return true;
  // 文档保留 2001:db8::/32
  if (/^2001:db8:/.test(h)) return true;

  return false;
}
