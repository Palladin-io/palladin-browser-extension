import type { ThemePreference, UiLocale } from '@shared/config/ui-preferences';
import type { PasskeyChoice } from '@shared/messaging/passkey-capture';
import en from '../../popup/locales/en.json';
import pl from '../../popup/locales/pl.json';
import { captureNoticeCloseIcon, captureNoticeCountdown, captureNoticeHeader, captureNoticeIdentity, CAPTURE_NOTICE_STYLES } from './capture-notice-chrome';
import { createClosedSurface } from './closed-surface';

export interface PasskeyNoticeEvents {
  /** One click on an unlocked vault is the whole confirmation. */
  signIn(passkey: PasskeyChoice): Promise<void>;
  /** Resolves false when the toolbar popup could not be opened. */
  unlock(): Promise<boolean>;
  /** Hands the request back to the browser. Closing the notice means the same. */
  anotherDevice(): void;
}
type CopyKey = Extract<keyof typeof en, `passkey.${string}`> | 'oneClick.signIn' | 'captureToast.unlock' | 'captureReview.close' | 'inline.openFromToolbar';

// A page can make the surface appear under a click already in progress.
const ARMING_DELAY_MS = 500;
const NOTE_MS = 6_000;
const STYLES = `
  .passkey-choices { margin-top:16px; }
  .passkey-choice { display:flex; align-items:center; gap:10px; width:100%; padding:12px; border-radius:8px; }
  .passkey-choice:hover { background:var(--cv-subtle); }
  .passkey-choice > * { pointer-events:none; }
  .passkey-choice small { font-weight:400; }
  .passkey-arrow { width:16px; height:16px; margin-left:auto; flex:none; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
  .passkey-footer > :only-child { grid-column:1 / -1; }
`;

/** Sign-in, locked and short-note states. Saving opens the capture review frame instead. */
export class PasskeyNotice {
  private readonly surface: ReturnType<typeof createClosedSurface>;
  private readonly panel: HTMLDivElement;
  private locale: UiLocale = 'en';
  private armedAt = 0;
  private busy = false;

  constructor(private readonly doc: Document, private readonly events: PasskeyNoticeEvents) {
    this.surface = createClosedSurface(doc, 'palladin-capture');
    for (const [key, value] of Object.entries({ top: '16px', right: '16px',
      width: 'min(420px, calc(100vw - 32px))', 'pointer-events': 'auto' })) this.surface.host.style.setProperty(key, value, 'important');
    const style = doc.createElement('style');
    style.textContent = CAPTURE_NOTICE_STYLES + STYLES;
    this.panel = doc.createElement('div');
    this.panel.className = 'panel';
    this.surface.shadow.append(style, this.panel);
    this.panel.addEventListener('keydown', event => { if (event.key === 'Escape' && event.isTrusted) this.handBack(); });
  }

  isOwnedSurface(element: Element): boolean { return element === this.surface.host; }

  setAppearance(locale: UiLocale, theme: ThemePreference): void {
    this.locale = locale;
    this.surface.host.dataset.theme = theme === 'system'
      ? this.doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' : theme;
  }

  /** The caller shows nothing when no passkey matches the site. */
  showSignIn(rpId: string, passkeys: readonly PasskeyChoice[]): void {
    const [only] = passkeys;
    if (!only) { this.hide(); return; }
    const body = this.body('passkey.signInTitle', rpId);
    if (passkeys.length === 1) {
      body.append(this.identity(rpId, only));
      this.render('passkey.signInTitle', body, this.button(this.text('oneClick.signIn'), 'primary', () => this.signIn(only)));
      return;
    }
    const list = this.doc.createElement('div');
    list.className = 'choices passkey-choices';
    for (const passkey of passkeys) {
      const choice = this.button('', 'choice passkey-choice', () => this.signIn(passkey));
      const arrow = this.doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      arrow.setAttribute('viewBox', '0 0 16 16'); arrow.setAttribute('class', 'passkey-arrow'); arrow.setAttribute('aria-hidden', 'true');
      const path = this.doc.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M3 8h9M8.5 4.5 12 8l-3.5 3.5');
      arrow.append(path);
      choice.append(...this.identity(rpId, passkey).children, arrow);
      list.append(choice);
    }
    body.append(list);
    this.render('passkey.signInTitle', body);
  }

  showLocked(purpose: 'save' | 'sign-in', openFailed = false): void {
    const title = purpose === 'save' ? 'passkey.saveTitle' : 'passkey.signInTitle';
    const body = this.body(title, this.text(openFailed ? 'inline.openFromToolbar' : purpose === 'save' ? 'passkey.lockedSave' : 'passkey.lockedSignIn'));
    if (openFailed) body.querySelector('.site')!.setAttribute('role', 'alert');
    this.render(title, body, this.button(this.text('captureToast.unlock'), 'primary', async () => {
      if (!await this.events.unlock()) this.showLocked(purpose, true);
    }));
  }

  showOtherExtension(): void {
    const header = this.header(() => this.hide());
    header.append(captureNoticeCountdown(this.doc, NOTE_MS, () => this.hide()));
    this.mount('passkey.otherExtension', 'status', header, this.body('passkey.otherExtension'));
  }

  hide(): void { this.surface.host.remove(); this.panel.replaceChildren(); }

  private handBack(): void { this.hide(); this.events.anotherDevice(); }

  private async signIn(passkey: PasskeyChoice): Promise<void> {
    try { await this.events.signIn(passkey); this.hide(); }
    catch { this.panel.querySelector('.site')?.replaceWith(this.line(this.text('passkey.signInError'), true)); }
  }

  private render(label: CopyKey, body: HTMLElement, primary?: HTMLButtonElement): void {
    const footer = this.doc.createElement('div');
    footer.className = 'footer cv-action-row passkey-footer';
    footer.append(this.button(this.text('passkey.anotherDevice'), 'secondary', () => this.handBack()), ...(primary ? [primary] : []));
    this.mount(label, 'region', this.header(() => this.handBack()), body, footer);
  }

  private mount(label: CopyKey, role: 'region' | 'status', ...content: Node[]): void {
    this.panel.setAttribute('role', role);
    this.panel.setAttribute('aria-label', this.text(label));
    this.panel.replaceChildren(...content);
    if (this.surface.host.isConnected) return;
    this.armedAt = performance.now() + ARMING_DELAY_MS;
    this.doc.documentElement.append(this.surface.host);
  }

  private header(onClose: () => void): HTMLDivElement {
    const header = captureNoticeHeader(this.doc);
    const close = this.button('', 'close', onClose);
    close.setAttribute('aria-label', this.text('captureReview.close'));
    close.append(captureNoticeCloseIcon(this.doc));
    header.append(close);
    return header;
  }

  private body(title: CopyKey, detail?: string): HTMLDivElement {
    const body = this.doc.createElement('div');
    body.className = 'notice-body';
    const heading = this.doc.createElement('h2');
    heading.className = 'notice-title';
    heading.textContent = this.text(title);
    body.append(heading);
    if (detail) body.append(this.line(detail));
    return body;
  }

  private line(text: string, error = false): HTMLDivElement {
    const line = this.doc.createElement('div');
    line.className = error ? 'site error' : 'site';
    line.textContent = text;
    if (error) line.setAttribute('role', 'alert');
    return line;
  }

  private identity(site: string, passkey: PasskeyChoice): HTMLDivElement {
    const detail = [passkey.account, passkey.vaultName].join(' · ');
    return captureNoticeIdentity(this.doc, { kind: 'passkey', site, name: passkey.name, detail,
      ...(passkey.iconDataUrl ? { iconDataUrl: passkey.iconDataUrl } : {}) }, detail);
  }

  private button(label: string, className: string, action: () => void | Promise<void>): HTMLButtonElement {
    const button = this.doc.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = label;
    button.addEventListener('click', event => {
      if (this.busy || performance.now() < this.armedAt || !this.surface.acceptsAction(event, button)) return;
      void this.run(action);
    });
    return button;
  }

  private async run(action: () => void | Promise<void>): Promise<void> {
    const controls = [...this.panel.querySelectorAll('button')];
    this.busy = true;
    const pending = action();
    if (pending) for (const control of controls) control.disabled = true;
    try { await pending; }
    finally { this.busy = false; for (const control of controls) control.disabled = false; }
  }

  private text(key: CopyKey): string { return (this.locale === 'pl' ? pl : en)[key]; }
}
