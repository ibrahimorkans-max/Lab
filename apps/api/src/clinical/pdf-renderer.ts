import { existsSync } from 'node:fs';
import { Inject, Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import puppeteer, { Browser } from 'puppeteer-core';
import { APP_CONFIG, AppConfig } from '../config/config';

const CANDIDATES = [
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export function findChromium(configured?: string): string | null {
  if (configured) return existsSync(configured) ? configured : null;
  return CANDIDATES.find((p) => existsSync(p)) ?? null;
}

/**
 * HTML-to-PDF with headless Chromium (spec RPT-001). Uses an installed Chromium,
 * Chrome or Edge, so nothing is downloaded at runtime and it works offline on a
 * Branch Node. One browser is kept open and reused.
 */
@Injectable()
export class PdfRenderer implements OnModuleDestroy {
  private browser: Promise<Browser> | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  /** `header`/`footer` replace the page header and footer (a letterhead, RPT-008); the HTML's @page margins make room for them. */
  async render(html: string, footerLabel: string, opts: { header?: string; footer?: string } = {}): Promise<Buffer> {
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    try {
      await page.setJavaScriptEnabled(false);
      await page.setContent(html, { waitUntil: 'load' });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: true,
        headerTemplate: opts.header ?? '<span></span>',
        footerTemplate: opts.footer ?? `<div style="font-size:7.5pt;width:100%;padding:0 14mm;color:#666;display:flex;justify-content:space-between">
          <span>${footerLabel.replace(/[<>&]/g, '')}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
      });
      return Buffer.from(pdf);
    } finally {
      await page.close().catch(() => {});
    }
  }

  private getBrowser(): Promise<Browser> {
    if (!this.browser) {
      const executablePath = findChromium(this.config.chromiumPath);
      if (!executablePath) {
        throw new ServiceUnavailableException({
          code: 'pdf_renderer_missing',
          message: 'No Chromium, Chrome or Edge was found for PDF reports. Install one or set CHROMIUM_PATH.',
        });
      }
      this.browser = puppeteer.launch({
        executablePath,
        headless: true,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--disable-extensions'],
      });
      this.browser.catch(() => (this.browser = null));
    }
    return this.browser;
  }

  async onModuleDestroy() {
    if (this.browser) await (await this.browser.catch(() => null))?.close().catch(() => {});
  }
}
