// 檔案用途：提供防禦 SSRF（DNS 解析後 IANA 公網單播 IP 驗證、socket IP 釘選、禁用 HTTP 重導向）的執行期 HTTPS 傳輸層；所在層：網路傳輸邊界（不匯入至 src/index.ts）；主要關聯：src/adapters/contract.ts、src/adapters/gitea.ts、src/adapters/gitlab.ts、src/server/check-run.ts。
import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { normalizeAllowedHost } from './contract.ts';
import { InputError } from '../model.ts';

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export type DnsResolveFn = (hostname: string) => Promise<readonly string[]>;

export type HttpResponse = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

export type HttpTransportOptions = {
  readonly allowedHosts: readonly string[];
  readonly allowedPorts?: readonly number[];
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly resolveHost?: DnsResolveFn;
  // 僅供本機 Docker／整合測試連往 127.0.0.1 明文測試實例之顯式開關，生產預設永遠為 false。
  readonly allowInsecureTestLoopback?: boolean;
};

export type HttpRequestInput = {
  readonly host: string;
  readonly path: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly port?: number;
};

export class HttpTransportError extends Error {
  public readonly code: 'ssrfBlocked' | 'redirectBlocked' | 'timeout' | 'responseTooLarge' | 'network';
  constructor(
    code: 'ssrfBlocked' | 'redirectBlocked' | 'timeout' | 'responseTooLarge' | 'network',
    message: string,
  ) {
    super(message);
    this.name = 'HttpTransportError';
    this.code = code;
  }
}

function parseIpv4Int(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function inCidr4(ipInt: number, baseInt: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
}

function isSpecialPurposeIpv4Int(ipInt: number): boolean {
  // 僅允許全球公網單播 IPv4；攔截 RFC 1918、迴路、鏈路本機/IMDS、CGNAT、群播、保留與測試網段。
  const blocked: readonly [number, number][] = [
    [0x00000000, 8],  // 0.0.0.0/8 ("This network")
    [0x0a000000, 8],  // 10.0.0.0/8 (RFC 1918)
    [0x64400000, 10], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 8],  // 127.0.0.0/8 (Loopback)
    [0xa9fe0000, 16], // 169.254.0.0/16 (Link-local / Cloud IMDS)
    [0xac100000, 12], // 172.16.0.0/12 (RFC 1918)
    [0xc0000000, 24], // 192.0.0.0/24 (IETF Protocol Assignments)
    [0xc0000200, 24], // 192.0.2.0/24 (TEST-NET-1)
    [0xc0586300, 24], // 192.88.99.0/24 (6to4 Relay Anycast)
    [0xc0a80000, 16], // 192.168.0.0/16 (RFC 1918)
    [0xc6120000, 15], // 198.18.0.0/15 (Benchmarking)
    [0xc6336400, 24], // 198.51.100.0/24 (TEST-NET-2)
    [0xcb007100, 24], // 203.0.113.0/24 (TEST-NET-3)
    [0xa83f8110, 32], // 168.63.129.16/32 (Azure WireServer / Fabric control plane — listed global by IANA)
    [0xe0000000, 4],  // 224.0.0.0/4 (Multicast)
    [0xf0000000, 4],  // 240.0.0.0/4 (Reserved / Broadcast)
  ];
  return blocked.some(([base, prefix]) => inCidr4(ipInt, base, prefix));
}

function expandIpv6Words(rawIp: string): number[] | null {
  if (!rawIp || rawIp.includes('%')) return null;
  const ip = rawIp;

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Int(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const words = parseSide(halves[0]!);
    return words && words.length === 8 ? words : null;
  }
  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right || left.length + right.length >= 8) return null;
  const fill = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

export function isGlobalPublicUnicastIp(rawIp: string): boolean {
  if (typeof rawIp !== 'string') return false;
  const trimmed = rawIp.trim();
  // 嚴格拒絕前後空白與 IPv6 Zone ID（%eth0 / %lo0），避免 Node isIP() 放行帶介面索引之鏈路或本機位址。
  if (!trimmed.length || trimmed !== rawIp || trimmed.includes('%')) return false;

  const family = isIP(trimmed);
  if (family === 4) {
    const v4 = parseIpv4Int(trimmed);
    return v4 !== null && !isSpecialPurposeIpv4Int(v4);
  }
  if (family === 6) {
    const words = expandIpv6Words(trimmed);
    if (!words) return false;
    const isAllZero = words.every((w) => w === 0);
    // ::/128 與 ::1/128
    if (isAllZero || (words.slice(0, 7).every((w) => w === 0) && words[7] === 1)) return false;
    // 依 RFC §5 無條件封鎖 IPv4 相容／映射／轉譯過渡前綴（::/96、::ffff:0:0/96、::ffff:0:0:0/96），防止 NAT/轉譯器繞過。
    const prefixZero96 = words.slice(0, 6).every((w) => w === 0);
    const isV4Mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
    const isSiitTranslated = words.slice(0, 4).every((w) => w === 0) && words[4] === 0xffff && words[5] === 0;
    if (prefixZero96 || isV4Mapped || isSiitTranslated) {
      return false;
    }
    // Discard-only 100::/64 (RFC 6666)
    if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return false;
    // 依 RFC §5 無條件封鎖 NAT64 well-known prefix 64:ff9b::/96 與 local-use 64:ff9b:1::/48 (RFC 8215)
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
      return false;
    }
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0x0001) return false;
    // 依 RFC §5 無條件封鎖 6to4 2002::/16 過渡前綴
    if (words[0] === 0x2002) {
      return false;
    }
    // 2001::/23 IETF Protocol Assignments (含 Teredo 2001:0000::/32、Benchmarking 2001:2::/48)、ORCHID/ORCHIDv2 (2001:10::/28, 2001:20::/28) 與 Documentation 2001:db8::/32
    if (words[0] === 0x2001) {
      const w1 = words[1]!;
      if ((w1 & 0xfe00) === 0x0000 || (w1 & 0xfff0) === 0x0010 || (w1 & 0xfff0) === 0x0020 || w1 === 0x0db8) {
        return false;
      }
    }
    // RFC 9637 Documentation prefix 3fff::/20
    if (words[0] === 0x3fff && (words[1]! & 0xf000) === 0x0000) return false;
    // Link-local fe80::/10, ULA fc00::/7, Multicast ff00::/8
    if ((words[0]! & 0xffc0) === 0xfe80) return false;
    if ((words[0]! & 0xfe00) === 0xfc00) return false;
    if ((words[0]! & 0xff00) === 0xff00) return false;
    // 僅放行 2000::/3 全球單播位址
    return (words[0]! & 0xe000) === 0x2000;
  }
  return false;
}

async function defaultDnsResolve(hostname: string): Promise<readonly string[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
  }
  return out;
}

export class StrictHttpClient {
  private readonly allowedHosts: readonly string[];
  private readonly allowedPorts: readonly number[];
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly resolveHost: DnsResolveFn;
  private readonly allowInsecureTestLoopback: boolean;

  constructor(options: HttpTransportOptions) {
    if (!Array.isArray(options.allowedHosts) || options.allowedHosts.length === 0) {
      throw new InputError('allowedHosts');
    }
    this.allowedHosts = options.allowedHosts.map((h) => normalizeAllowedHost(h, options.allowedHosts));
    const rawPorts = options.allowedPorts ?? [443];
    if (!Array.isArray(rawPorts) || rawPorts.length === 0) {
      throw new InputError('allowedPorts');
    }
    const validPorts: number[] = [];
    for (const p of rawPorts) {
      if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 1 || p > 65535) {
        throw new InputError('allowedPorts');
      }
      if (!validPorts.includes(p)) validPorts.push(p);
    }
    this.allowedPorts = validPorts;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.resolveHost = options.resolveHost ?? defaultDnsResolve;
    this.allowInsecureTestLoopback = options.allowInsecureTestLoopback === true;
  }

  public async request(input: HttpRequestInput): Promise<HttpResponse> {
    if (!input.path.startsWith('/') || input.path.includes('..') || /[\x00-\x1f\x7f\s]/.test(input.path)) {
      throw new InputError('path');
    }
    if (input.port !== undefined) {
      if (typeof input.port !== 'number' || !Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65535) {
        throw new InputError('port');
      }
    }
    const method = input.method ?? 'GET';

    // 僅限本機整合測試顯式啟用 allowInsecureTestLoopback 且主機為 127.0.0.1 / localhost 時，才允許本機明文迴路連線。
    let connectIp: string;
    let tlsServername: string | undefined;
    let hostHeader: string;
    let useHttp = false;
    let port: number;

    const deadlineAtMs = Date.now() + this.timeoutMs;
    if (this.allowInsecureTestLoopback && (input.host === '127.0.0.1' || input.host === 'localhost')) {
      connectIp = '127.0.0.1';
      port = input.port ?? 80;
      hostHeader = input.port !== undefined ? `${input.host}:${port}` : input.host;
      useHttp = true;
    } else {
      port = input.port ?? 443;
      // 生產連線強制鎖定 443（或顯式配置的 allowedPorts），阻絕跨連接埠探測內部服務。
      if (!this.allowedPorts.includes(port)) {
        throw new HttpTransportError('ssrfBlocked', `Disallowed outbound port ${port}`);
      }
      const canonicalHost = normalizeAllowedHost(input.host, this.allowedHosts);
      // 將 DNS 解析納入同一條請求牆上時鐘上限，避免卡死的 DNS 查詢繞過 timeoutMs 霸佔 Worker 租約。
      let dnsTimer: ReturnType<typeof setTimeout> | null = null;
      let ips: string[];
      try {
        const remainingDnsMs = deadlineAtMs - Date.now();
        if (remainingDnsMs <= 0) {
          throw new HttpTransportError('timeout', `Request deadline exceeded after ${this.timeoutMs}ms`);
        }
        ips = await Promise.race([
          this.resolveHost(canonicalHost),
          new Promise<never>((_, reject) => {
            dnsTimer = setTimeout(() => {
              reject(new HttpTransportError('timeout', `DNS lookup deadline exceeded after ${this.timeoutMs}ms`));
            }, remainingDnsMs);
          }),
        ]);
      } finally {
        if (dnsTimer !== null) {
          clearTimeout(dnsTimer);
          dnsTimer = null;
        }
      }
      if (!ips.length) {
        throw new HttpTransportError('ssrfBlocked', `DNS resolution returned no addresses for ${canonicalHost}`);
      }
      // 必須對全部解析結果檢查公網單播，避免雙棧／輪詢紀錄夾帶內網 IP。
      for (const ip of ips) {
        if (!isGlobalPublicUnicastIp(ip)) {
          throw new HttpTransportError('ssrfBlocked', `Resolved non-public IP ${ip} for ${canonicalHost}`);
        }
      }
      connectIp = ips[0]!;
      tlsServername = canonicalHost;
      hostHeader = port === 443 ? canonicalHost : `${canonicalHost}:${port}`;
    }

    const remainingTimeoutMs = deadlineAtMs - Date.now();
    if (remainingTimeoutMs <= 0) {
      throw new HttpTransportError('timeout', `Request deadline exceeded after ${this.timeoutMs}ms`);
    }

    // 先剔除呼叫端可能夾帶的任何大小寫 host 標頭，防止重複或偽造 Host 標頭繞過白名單主機綁定。
    const reqHeaders: Record<string, string> = {};
    if (input.headers) {
      for (const [k, v] of Object.entries(input.headers)) {
        if (k.toLowerCase() === 'host') continue;
        reqHeaders[k] = v;
      }
    }
    reqHeaders.Host = hostHeader;
    if (input.body !== undefined && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(input.body, 'utf8'));
    }

    return await new Promise<HttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      let req: http.ClientRequest | null = null;
      const clearDeadline = () => {
        if (deadlineTimer !== null) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearDeadline();
        rejectPromise(err);
      };
      // Node 的 socket timeout 僅偵測閒置，另設扣除 DNS 耗時後的總執行時間上限以防慢滴回應長期霸佔連線與租約。
      let deadlineTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        if (req) req.destroy();
        fail(new HttpTransportError('timeout', `Request deadline exceeded after ${this.timeoutMs}ms`));
      }, remainingTimeoutMs);

      const onResponse = (res: http.IncomingMessage) => {
        const status = res.statusCode ?? 0;
        // 強制 redirect: 'manual' 語意：任何 3xx 重導向一律 fail closed 拒收，避免跳轉至內網或外域。
        if (status >= 300 && status < 400) {
          res.resume();
          fail(new HttpTransportError('redirectBlocked', `HTTP redirect ${status} blocked`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > this.maxBytes) {
            if (req) req.destroy();
            fail(new HttpTransportError('responseTooLarge', `Response exceeded ${this.maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearDeadline();
          resolvePromise({
            status,
            headers: normalizeHeaders(res.headers),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => fail(new HttpTransportError('network', err.message)));
      };

      // 捕捉 http/https.request、write 或 end 的同步例外（例如非法標頭值），確保 deadlineTimer 必定被清除。
      try {
        // 直接連接已驗證的 IP（socket IP pinning），並為 TLS 綁定白名單主機名稱作為 SNI 與憑證驗證目標。
        req = useHttp
          ? http.request({ host: connectIp, port, path: input.path, method, headers: reqHeaders, timeout: remainingTimeoutMs }, onResponse)
          : https.request(
              {
                host: connectIp,
                port,
                path: input.path,
                method,
                headers: reqHeaders,
                servername: tlsServername,
                rejectUnauthorized: true,
                timeout: remainingTimeoutMs,
              },
              onResponse,
            );

        req.on('timeout', () => {
          req?.destroy();
          fail(new HttpTransportError('timeout', `Request timed out after ${this.timeoutMs}ms`));
        });
        req.on('error', (err) => fail(new HttpTransportError('network', err.message)));

        if (input.body !== undefined) {
          req.write(input.body);
        }
        req.end();
      } catch (err) {
        req?.destroy();
        fail(err instanceof Error ? err : new HttpTransportError('network', String(err)));
      }
    });
  }
}
