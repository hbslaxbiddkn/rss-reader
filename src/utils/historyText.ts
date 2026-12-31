/**
 * Pure typography & date helpers for tiered Browsing History (Scheme B plain text + ISO week keys).
 */

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function normalizeRemoteUrl(raw: string, baseUrl?: string): string {
  const t = (raw || '').trim();
  if (!t || t.startsWith('data:') || t.startsWith('javascript:')) return '';
  if (t.startsWith('//')) return `https:${t}`;
  if (t.startsWith('http://') || t.startsWith('https://')) return t;
  if (baseUrl) {
    try {
      const resolved = new URL(t, baseUrl).toString();
      if (resolved.startsWith('http://') || resolved.startsWith('https://')) return resolved;
    } catch {
      // ignore invalid URL
    }
  }
  return '';
}

/**
 * Strips HTML into clean, uniform plain-text paragraphs (Scheme B) and collects unique remote image URLs.
 */
export function extractPlainTextAndImages(
  html: string,
  baseUrl?: string
): {
  contentText: string;
  imageUrls: string[];
  charCount: number;
} {
  if (!html || !html.trim()) {
    return { contentText: '', imageUrls: [], charCount: 0 };
  }

  const imageSet = new Set<string>();
  const imgTagRe = /<img\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = imgTagRe.exec(html)) !== null) {
    const tag = m[0];
    const srcMatch =
      /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag) ||
      /\bdata-src\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (srcMatch?.[1]) {
      const norm = normalizeRemoteUrl(srcMatch[1], baseUrl);
      if (norm) imageSet.add(norm);
    }
  }

  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|blockquote|li|h1|h2|h3|h4|h5|h6|tr|figcaption)>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeHtmlEntities(stripped)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    contentText: decoded,
    imageUrls: Array.from(imageSet),
    charCount: decoded.replace(/\s+/g, '').length,
  };
}

/**
 * Formats Scheme B plain text cleanly into safe HTML paragraphs for ArticleReader fallback display.
 */
export function plainTextToArticleHtml(text: string): string {
  if (!text || !text.trim()) return '';
  const escape = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  return text
    .split(/\n{2,}/)
    .map((para) => para.trim())
    .filter(Boolean)
    .map((para) => `<p>${escape(para).replace(/\n/g, '<br />')}</p>`)
    .join('\n');
}

/**
 * Computes local ISO week key ("YYYY-Www") for consistent weekly cold archiving.
 */
export function getIsoWeekKey(isoOrDate: string | Date): string {
  const raw = typeof isoOrDate === 'string' ? new Date(isoOrDate) : isoOrDate;
  const d = Number.isNaN(raw.getTime()) ? new Date() : new Date(raw.getFullYear(), raw.getMonth(), raw.getDate());
  const day = d.getDay() || 7; // Mon=1 .. Sun=7
  d.setDate(d.getDate() + 4 - day);
  const yearStart = new Date(d.getFullYear(), 0, 1);
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function getWeekDateRangeLabel(weekKey: string): string {
  const m = /^(\d{4})-W(\d{2})$/.exec(weekKey);
  if (!m) return weekKey;
  const year = Number(m[1]);
  const week = Number(m[2]);
  const jan4 = new Date(year, 0, 4);
  const jan4Day = jan4.getDay() || 7;
  const monday = new Date(year, 0, 4 - jan4Day + 1 + (week - 1) * 7);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const fmt = (dt: Date) => `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  return `${fmt(monday)} ~ ${fmt(sunday)}`;
}

export function getLocalDateKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function getLocalMonthKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function formatDateGroupHeader(dateKey: string): string {
  if (!dateKey) return '更早';
  const now = new Date();
  const today = getLocalDateKey(now.toISOString());
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  const yesterday = getLocalDateKey(y.toISOString());
  if (dateKey === today) return '今天';
  if (dateKey === yesterday) return '昨天';
  return dateKey;
}

export function formatHistoryClock(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const key = getLocalDateKey(iso);
  const now = new Date();
  if (key === getLocalDateKey(now.toISOString())) {
    return `${hh}:${mm}`;
  }
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (key === getLocalDateKey(y.toISOString())) {
    return `昨天 ${hh}:${mm}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function isWifiConnection(): boolean {
  try {
    const nav = navigator as Navigator & {
      connection?: { type?: string; effectiveType?: string; saveData?: boolean };
    };
    const conn = nav.connection;
    if (!conn) return true; // iOS WKWebView lacks NetworkInformation API; treat as Wi-Fi unless explicitly cellular
    if (conn.saveData) return false;
    if (conn.type) {
      return conn.type === 'wifi' || conn.type === 'ethernet' || conn.type === 'none' || conn.type === 'unknown';
    }
    return true;
  } catch {
    return true;
  }
}
