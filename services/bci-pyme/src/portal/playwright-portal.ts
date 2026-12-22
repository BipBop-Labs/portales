import { randomUUID } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type BrowserContext,
  type BrowserType,
  type Frame,
  type Locator,
  type Page,
} from 'playwright';
import { validateDownloadedFile, type SupportedDownloadMediaType } from '../../../../packages/runtime/src/downloads.js';
import { PortalError } from '../errors.js';
import { asPortalError } from '../../../../packages/runtime/src/errors.js';
import type { BusinessOption } from '../tasks/businesses-list.js';
import type { AccountOption, BciPymePortal, CartolaSelection, Recipient, RecipientCreation, RecipientProgress } from './types.js';
import type { BciCredentials, LoginPortal } from '../tasks/auth-login.js';
import { openBrowserSession, saveBrowserSession } from './browser-session.js';
import { requireSafeProfile } from '../auth/auth-state.js';
import { hasExactRecipientDeleteQuestion } from './recipient-delete.js';
import { bciContract, describeBciPage, requireBciPageState } from './page-state.js';
import { classifyPage, type Classification, type PageDescription } from '../../../../packages/runtime/src/page-state.js';
import { sanitizeRoute } from '../../../../packages/runtime/src/observation.js';

export const publicLoginUrl = 'https://www.bci.cl/corporativo/banco-en-linea/pyme';
export const authenticatedShellUrl = 'https://bel.bci.cl/cl/bci/aplicaciones/contenidoLayoutOSSPyme.jsf';
export const businessSelectorUrl = 'https://bel.bci.cl/cl/bci/aplicaciones/seguridad/autenticacion/vista/vistaSelectorConvenio.jsf';
export const deviceOmitName = /^omitir(?: por ahora)?$/iu;

/** The observed optional-cookie banner can cover native login at the default viewport. */
export async function dismissOptionalBciCookies(page: Pick<Page, 'getByRole'>): Promise<boolean> {
  const reject = page.getByRole('button', { name: 'Rechazar opcionales', exact: true });
  const count = await reject.count();
  if (count === 0) return false;
  if (count !== 1) throw new PortalError('CONTRACT_MISMATCH', 'Expected at most one optional-cookie rejection control.');
  if (!await reject.isVisible()) return false;
  await reject.click();
  await reject.waitFor({ state: 'hidden', timeout: 10_000 });
  return true;
}
const detailedWorkbookLabels = [
  'Fecha de transacción',
  'Código de transacción',
  'Glosa detalle',
  'Ingreso (+)',
  'Egreso (-)',
  'Saldo contable',
] as const;

/** Submits the observed native POST form once while preserving Playwright's navigation lifecycle. */
export async function submitObservedLogin(control: Pick<Locator, 'click'>, submissionStarted: () => void = () => undefined): Promise<void> {
  // Click can submit and then time out awaiting navigation: mark the ambiguous boundary before awaiting it.
  submissionStarted();
  await control.click();
}

export function shouldProbeAuthenticatedSession(pageUrl: string, alreadyProbed: boolean): boolean {
  return !alreadyProbed && /\/LoginJSFGenerico(?:[?#]|$)/u.test(pageUrl);
}

export function isAuthenticatedLocation(
  pageUrl: string,
  frameUrls: string[],
  movementControls: number,
  businessRows: number,
): boolean {
  return (/vistaSelectorConvenio\.jsf/iu.test(pageUrl) && businessRows > 0)
    || frameUrls.some((url) => /fe-oss-shell-dashboard/iu.test(url))
    || movementControls === 1;
}

export function isExpiredSessionLocation(pageUrl: string): boolean {
  return /\/seguridad\/loginNoSesion\.jsf(?:[?#]|$)/u.test(pageUrl);
}

export function privateBciPaths(profile: string, stateRoot: string, dataRoot: string) {
  requireSafeProfile(profile);
  const base = ['portales', 'bci-pyme', profile];
  return {
    profileDirectory: join(stateRoot, ...base, 'browser'),
    downloadDirectory: join(dataRoot, ...base, 'downloads'),
  };
}

type PersistentLaunchOptions = Parameters<BrowserType['launchPersistentContext']>[1];

export function browserLaunchOptions(proxyServer: string | undefined): PersistentLaunchOptions {
  return {
    acceptDownloads: true,
    channel: 'chrome',
    headless: false,
    ...(proxyServer === undefined ? {} : { proxy: { server: proxyServer } }),
  };
}

async function requireUnique(locator: Locator, description: string): Promise<Locator> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: 30_000 });
  } catch {
    throw new PortalError('PORTAL_CHANGED', `Expected exactly one ${description}.`);
  }
  const visible: Locator[] = [];
  for (const candidate of await locator.all()) {
    if (await candidate.isVisible()) visible.push(candidate);
  }
  if (visible.length !== 1) {
    throw new PortalError('PORTAL_CHANGED', `Expected exactly one ${description}.`);
  }
  return visible[0] as Locator;
}

async function requireUniqueVisible(locator: Locator, description: string): Promise<Locator> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: 30_000 });
  } catch {
    throw new PortalError('PORTAL_CHANGED', `Expected exactly one visible ${description}.`);
  }
  const visible: Locator[] = [];
  for (const candidate of await locator.all()) {
    if (await candidate.isVisible()) visible.push(candidate);
  }
  if (visible.length !== 1) {
    throw new PortalError('CONTRACT_MISMATCH', `Contract mismatch: expected exactly one visible ${description}, observed ${String(visible.length)}.`, {
      recovery: { stage: 'navigate', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.json#download-menu' },
    });
  }
  return visible[0] as Locator;
}

/** Optional dashboard overlays in the layout frame, each with its own close control. */
const dashboardAnnouncements = [
  { dialog: '[role="dialog"][aria-modal="true"]', close: 'img.cerrar-modal-vertical' },
  // "Misión Pyme" promotion: its backdrop covers every shortcut although the card declares no aria-modal.
  { dialog: '#bci-mp-cm-card[role="dialog"]', close: '#bci-mp-cm-close' },
] as const;

/**
 * Names what blocked a click, from Playwright's timeout log. Returns only tag, id, and class tokens
 * or a static state, never element text or other attributes, so the result is safe to report.
 */
export function describeClickObstacle(timeoutMessage: string): string {
  const interceptions = [...timeoutMessage.matchAll(/^.*intercepts pointer events.*$/gmu)];
  const last = interceptions.at(-1)?.[0];
  if (last !== undefined) {
    const elements = [...last.matchAll(/<([a-z][a-z0-9-]*)((?:\s+[^\s=>]+(?:="[^"]*")?)*)\s*\/?>/giu)].map(([, tag = '', attributes = '']) => {
      const id = /\sid="([\w-]+)"/u.exec(attributes)?.[1];
      const classes = (/\sclass="([^"]*)"/u.exec(attributes)?.[1] ?? '').split(/\s+/u).filter((name) => /^[\w-]+$/u.test(name)).slice(0, 4);
      return `${tag}${id === undefined ? '' : `#${id}`}${classes.map((name) => `.${name}`).join('')}`;
    });
    return `covered by ${elements.join(' inside ') || 'an unidentified element'}`;
  }
  const state = /element is (not stable|not visible|not enabled|outside of the viewport)/u.exec(timeoutMessage)?.[1];
  return state ?? 'no obstacle reported';
}

export class PlaywrightBciPymePortal implements BciPymePortal {
  private contextClosed = false;
  private activeMovements: { movements: Frame; business: BusinessOption } | undefined;

  private constructor(
    private readonly context: BrowserContext,
    private readonly page: Page,
    private readonly downloadDirectory: string,
    private readonly profileDirectory: string,
  ) {
    context.on('close', () => { this.contextClosed = true; });
  }

  static async open(profile: string): Promise<PlaywrightBciPymePortal> {
    const stateRoot = process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
    const dataRoot = process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
    const paths = privateBciPaths(profile, stateRoot, dataRoot);
    await mkdir(paths.profileDirectory, { recursive: true, mode: 0o700 });
    await mkdir(paths.downloadDirectory, { recursive: true, mode: 0o700 });
    await chmod(paths.profileDirectory, 0o700);
    await chmod(paths.downloadDirectory, 0o700);
    const context = await openBrowserSession(paths.profileDirectory, {
      ...browserLaunchOptions(process.env.PORTALES_BROWSER_PROXY),
      downloadsPath: paths.downloadDirectory,
    });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(businessSelectorUrl, { waitUntil: 'domcontentloaded' });
      return new PlaywrightBciPymePortal(context, page, paths.downloadDirectory, paths.profileDirectory);
    } catch (error: unknown) {
      await context.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    try {
      if (!this.contextClosed) await saveBrowserSession(this.context, this.profileDirectory);
    } catch (error: unknown) {
      // A closed browser cannot checkpoint; retain the original operation failure.
      if (!this.contextClosed) throw error;
    } finally {
      await this.context.close();
    }
  }

  async requireAuthenticatedSession(): Promise<void> {
    await requireNoSelectorSystemError(this.page);
    const stopLabels = ['CAPTCHA', 'MFA', 'Turnstile', 'Cuenta bloqueada', 'Acceso bloqueado'];
    for (const label of stopLabels) {
      if (await this.page.getByText(label, { exact: true }).count() > 0) {
        const code = label.includes('bloquead') ? 'ACCOUNT_BLOCKED' : 'ADDITIONAL_AUTH_REQUIRED';
        throw new PortalError(code, `The portal displayed a stop condition: ${label}.`);
      }
    }
    let movementControls = 0;
    for (const frame of this.page.frames()) {
      movementControls += await frame.getByRole('link', { name: 'Mis Movimientos', exact: true })
        .or(frame.getByRole('button', { name: 'Mis Movimientos', exact: true })).count();
    }
    if (isAuthenticatedLocation(
      this.page.url(),
      this.page.frames().map((frame) => frame.url()),
      movementControls,
      /vistaSelectorConvenio\.jsf/iu.test(this.page.url()) ? await (await this.businessRows()).count() : 0,
    )) return;
    if (isExpiredSessionLocation(this.page.url())
      || await this.page.getByRole('button', { name: 'Ingresar', exact: true }).count() > 0) {
      throw new PortalError('SESSION_EXPIRED', 'The BCI session is not authenticated. Run auth login explicitly.', { recovery: { stage: 'session-check' } });
    }
    // Neither authenticated nor a known login page: report the smallest structural diff against the contract.
    await requireBciPageState(this.page, 'businesses.list', 'business-selector', { stage: 'session-check' });
    throw new PortalError('CONTRACT_MISMATCH', 'The authenticated BCI shell was not uniquely identifiable.', { recovery: { stage: 'session-check', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.json', nextCommand: 'portales bci-pyme observe businesses.list --profile <profile>' } });
  }

  /** Read-only structural observation for observe mode: classifies each expected state without login, writes, or downloads. */
  async observe(operation: 'businesses.list' | 'accounts.options' | 'cartolas.download', input: { businessId?: string }): Promise<{ states: Array<{ expectedState: string; description: PageDescription; classification: Classification; ariaSnapshot: string }>; stoppedBefore: string | null }> {
    const states: Array<{ expectedState: string; description: PageDescription; classification: Classification; ariaSnapshot: string }> = [];
    const loaded = await bciContract(operation);
    if (loaded === null) throw new PortalError('INTERNAL', `No dated contract declares ${operation}.`);
    const capture = async (expectedState: string, scope: Page | Frame): Promise<void> => {
      const state = loaded.contract.pageStates[expectedState];
      if (state === undefined) return;
      const description = await describeBciPage(this.page, state);
      const classification = classifyPage(loaded.contract, description, { candidates: [expectedState] });
      const ariaSnapshot = await scope.locator('body').ariaSnapshot({ timeout: 10_000 }).catch(() => '');
      states.push({ expectedState, description, classification, ariaSnapshot });
    };
    await this.page.goto(businessSelectorUrl, { waitUntil: 'domcontentloaded' });
    await this.page.locator('tr').filter({ has: this.page.locator("a[id*='linkConvenio']") }).first().waitFor({ state: 'visible', timeout: 30_000 }).catch(() => undefined);
    await capture('business-selector', this.page);
    if (operation === 'businesses.list') return { states, stoppedBefore: null };
    const businesses = await this.discoverBusinesses();
    const businessId = input.businessId ?? businesses[0]?.id;
    if (businessId === undefined || !businesses.some(({ id }) => id === businessId)) {
      throw new PortalError('INVALID_INPUT', 'Observation needs a discovered business ID.', { recovery: { nextCommand: 'portales bci-pyme businesses list --profile <profile>' } });
    }
    // Observation captures the live structure without asserting it: navigate, then describe.
    const { dashboard } = await this.openBusiness(businessId);
    await capture('dashboard', dashboard);
    const { movements } = await this.openMovementsFrom(dashboard);
    await capture('movements', movements);
    if (operation === 'accounts.options') return { states, stoppedBefore: null };
    const downloadButton = movements.getByRole('button', { name: /Descargar/iu }).first();
    if (await downloadButton.isVisible().catch(() => false)) {
      await downloadButton.click();
      await movements.getByText(/Descargar excel detallado/iu).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => undefined);
      await capture('download-menu', movements);
      await this.page.keyboard.press('Escape').catch(() => undefined);
    }
    return { states, stoppedBefore: 'expect-download' };
  }

  private async businessRows(): Promise<Locator> {
    await requireNoSelectorSystemError(this.page);
    const rows = this.page.locator('tr').filter({
      has: this.page.locator("a[id*='linkConvenio']"),
    });
    try {
      await rows.first().waitFor({ state: 'visible', timeout: 30_000 });
    } catch {
      // Classify before reporting "no rows": a provider error page, an expired session, or a changed selector are distinct.
      await requireNoSelectorSystemError(this.page);
      if (isExpiredSessionLocation(this.page.url())) {
        throw new PortalError('SESSION_EXPIRED', 'The BCI session is not authenticated. Run auth login explicitly.', { recovery: { stage: 'session-check' } });
      }
      await requireBciPageState(this.page, 'businesses.list', 'business-selector', { stage: 'navigate' });
      throw new PortalError('READINESS_TIMEOUT', 'No visible business rows appeared within the readiness budget although the selector structure matches the contract.', { recovery: { stage: 'navigate', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.json' } });
    }
    return rows;
  }

  async discoverBusinesses(): Promise<BusinessOption[]> {
    const values = await (await this.businessRows()).evaluateAll((rows) => rows.map((row) => {
      const link = row.querySelector("a[id*='linkConvenio']");
      const cells = row.querySelectorAll('td');
      return {
        id: link === null ? '' : link.textContent.trim(),
        label: cells.item(cells.length - 1).textContent.trim(),
      };
    }));
    if (values.some(({ id, label }) => id === '' || label === '')
      || new Set(values.map(({ id }) => id)).size !== values.length) {
      throw new PortalError('PORTAL_CHANGED', 'Business rows were incomplete or duplicated.');
    }
    return values;
  }

  private async waitForFrame(urlFragment: string, timeoutMs = 60_000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const frame = this.page.frames().find((candidate) => candidate.url().includes(urlFragment));
      if (frame !== undefined) return frame;
      await this.page.waitForTimeout(250);
    }
    const observed = this.page.frames().map((frame) => sanitizeRoute(frame.url())).filter((route) => route !== '/' && route !== '');
    throw new PortalError('CONTRACT_MISMATCH', `Contract mismatch: expected frame ${urlFragment}, observed frames ${observed.join(', ') || '(none)'}.`, {
      recovery: { stage: 'navigate', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.json', nextAction: 'Do not add delays or retry. Run observe and review the proposed contract diff.' },
    });
  }

  private async openBusiness(businessId: string): Promise<{ dashboard: Frame; business: BusinessOption }> {
    this.activeMovements = undefined;
    await this.page.goto(businessSelectorUrl, { waitUntil: 'domcontentloaded' });
    const businesses = await this.discoverBusinesses();
    const index = businesses.findIndex(({ id }) => id === businessId);
    if (index < 0) throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'The selected business ID was not discovered.', { recovery: { writeOutcome: 'not-sent' } });
    const business = businesses[index] as BusinessOption;
    const links = this.page.locator("a[id*='linkConvenio']");
    if (await links.count() !== businesses.length) throw new PortalError('PORTAL_CHANGED', 'Business controls changed before selection.');
    await links.nth(index).click();
    const dashboard = await this.waitForFrame('fe-oss-shell-dashboard');
    return { dashboard, business };
  }

  /** The dashboard can open announcements over its shortcuts; only their observed close controls dismiss them. */
  private async dismissDashboardAnnouncements(): Promise<void> {
    const layout = this.page.frames().find((frame) => frame.url().includes('fe-oss-shell-layout'));
    if (layout === undefined) return;
    for (const announcement of dashboardAnnouncements) {
      const dialog = layout.locator(announcement.dialog).filter({ visible: true });
      const count = await dialog.count();
      if (count === 0) continue;
      if (count > 1) throw new PortalError('CONTRACT_MISMATCH', 'The business dashboard showed more than one modal announcement.');
      await (await requireUnique(dialog.locator(announcement.close), 'announcement close control')).click();
      try {
        await dialog.waitFor({ state: 'hidden', timeout: 10_000 });
      } catch {
        throw new PortalError('READINESS_TIMEOUT', 'The dashboard announcement did not close. Inspect the business dashboard before retrying.');
      }
    }
  }

  /**
   * Announcements are optional and may open after the shortcut renders, and shortcuts near the
   * bottom-right can sit under the fixed help-chat bubble. Playwright dispatches no click while the
   * target is covered, so short attempts are safe for this read-only navigation.
   */
  private async clickDashboardShortcut(shortcut: Locator, description: string): Promise<void> {
    const deadline = Date.now() + 30_000;
    let obstacle = 'no obstacle reported';
    while (Date.now() < deadline) {
      await this.dismissDashboardAnnouncements();
      await shortcut.evaluate((element) => { element.scrollIntoView({ block: 'center' }); });
      try {
        await shortcut.click({ timeout: 2_000 });
        return;
      } catch (error: unknown) {
        if (!(error instanceof Error && error.name === 'TimeoutError')) {
          throw new PortalError('CONTRACT_MISMATCH', `The ${description} could not be clicked. Inspect the business dashboard before retrying.`);
        }
        obstacle = describeClickObstacle(error.message);
      }
    }
    throw new PortalError('READINESS_TIMEOUT', `The ${description} was not clickable for 30 seconds (${obstacle}). Inspect the business dashboard before retrying.`);
  }

  async prepareTransfer(transfer: import('../tasks/transferencias.js').Transfer, recipient: Recipient) {
    const { dashboard } = await this.openBusiness(transfer.businessId);
    await this.clickDashboardShortcut(await requireUnique(dashboard.getByText('Transferir', { exact: true }), 'Transferir shortcut'), 'Transferir');
    const frame = await this.waitForFrame('/fe-oss-shell-transferencia/dashboard');
    await (await requireUnique(frame.getByText('Transferir a terceros', { exact: true }), 'third-party transfer link')).click();
    const form = await this.waitForFrame('/fe-oss-shell-transferencia/addressee');
    const account = await requireUnique(form.locator('select'), 'origin account selector');
    const label = `Cuenta corriente N.º ${transfer.accountId}`;
    if ((await account.locator('option:checked').textContent())?.trim() !== label) {
      throw new PortalError('CONTRACT_MISMATCH', 'The preset transfer source differs from the selected account.');
    }
    const target = await requireUnique(form.getByPlaceholder(/Selecciona un destinatario/u), 'saved recipient search');
    await target.click();
    await target.fill(recipient.alias || recipient.name);
    await (await requireUnique(form.getByText(`N.° ${recipient.accountNumber}`, { exact: true }), 'matching destination account')).click();
    await requireUnique(form.getByText(`${recipient.bank} / N.°${recipient.accountNumber}`, { exact: true }), 'selected bank and destination');
    await requireUnique(form.getByText(recipient.rut, { exact: true }), 'selected recipient RUT');
    const amount = await requireUnique(form.getByPlaceholder('Ingresa un monto'), 'CLP amount');
    await amount.fill(String(transfer.amount));
    await (await requireUnique(form.getByText('Proveedores', { exact: true }), 'supplier payment type')).click();
    if (await form.getByText('El monto ingresado supera el saldo disponible en tu cuenta. Si decides continuar, guardaremos tu operación.', { exact: true }).isVisible()) {
      throw new PortalError('INVALID_INPUT', 'BCI reports insufficient available funds for an immediate transfer.');
    }
    const next = await requireUnique(form.getByRole('button', { name: 'Continuar', exact: true }), 'transfer submission');
    if ((await account.locator('option:checked').textContent())?.trim() !== label ||
      !(await form.getByLabel('Transferir ahora', { exact: true }).isChecked()) ||
      !(await form.getByLabel('Proveedores', { exact: true }).isChecked()) ||
      (await amount.inputValue()).replace(/[^0-9]/gu, '') !== String(transfer.amount) || !await next.isEnabled()) {
      throw new PortalError('CONTRACT_MISMATCH', 'The transfer form did not retain the selected source, amount, mode or payment type.');
    }
    return async (waiting: () => void) => {
      try {
        await next.click();
        await form.getByText('Autoriza tu transferencia con tu BciPass', { exact: true }).waitFor();
        waiting();
        await form.getByText('Transferencia exitosa', { exact: true }).waitFor({ timeout: 300_000 });
        const lines = (await form.locator('body').innerText()).split('\n').map(line => line.trim()).filter(Boolean);
        const field = (name: string) => lines.filter(line => line === name).length === 1 ? lines[lines.indexOf(name) + 1] : undefined;
        const operationNumber = field('N.° de operación:');
        if (!form.url().endsWith('/transfer-result') || !operationNumber || !/^\d+$/u.test(operationNumber) ||
          field('Monto transferido:') !== `$ ${transfer.amount.toLocaleString('es-CL')}` ||
          field('RUT del destinatario:')?.replace(/[.-]/gu, '') !== recipient.rut.replace(/[.-]/gu, '') ||
          field('N.° de cuenta de destino:') !== `N.° ${transfer.accountNumber}` ||
          field('N.° de cuenta de origen:') !== `Cuenta corriente N.° ${transfer.accountId}` ||
          field('Tipo de transferencia:') !== 'Pago de Proveedores' ||
          field('Banco del destinatario:')?.toLowerCase() !== (recipient.bank === 'Mercado Pago' ? 'mercadopago' : recipient.bank.toLowerCase())) {
          throw new Error('Receipt mismatch');
        }
        return { operationNumber, verified: true as const };
      } catch {
        throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'Check Consulta de Transferencias before any new payment.', { recovery: { writeOutcome: 'may-have-applied' } });
      }
    };
  }

  private async openRecipients(businessId: string): Promise<Frame> {
    const { dashboard } = await this.openBusiness(businessId);
    await this.clickDashboardShortcut(await requireUnique(dashboard.getByText('Mis Destinatarios', { exact: false }), 'Mis Destinatarios control'), 'Mis Destinatarios control');
    const recipients = await this.waitForFrame('fe-destinatarios-pyme');
    await requireUnique(recipients.getByRole('link', { name: 'Autorizados', exact: true }), 'authorized recipients tab');
    return recipients;
  }

  async listRecipients(businessId: string): Promise<Recipient[]> {
    const frame = await this.openRecipients(businessId);
    const result: Recipient[] = [];
    for (const status of ['authorized', 'pending'] as const) {
      const tab = frame.getByRole('link', { name: status === 'authorized' ? /^Autorizados$/u : /^Por autorizar(?: \d+)?$/u });
      await (await requireUnique(tab, 'recipient status tab')).click();
      const empty = frame.getByText('No existen destinatarios por autorizar', { exact: true });
      const table = frame.getByRole('table');
      try {
        await table.or(empty).first().waitFor({ state: 'visible', timeout: 30_000 });
      } catch {
        throw new PortalError('PORTAL_CHANGED', 'Recipient list did not load. Inspect the selected status tab before retrying.');
      }
      if (await empty.isVisible()) continue;
      const next = await requireUnique(frame.getByRole('button', { name: 'keyboard_arrow_right', exact: true }), 'recipient pagination control');
      if (await next.isEnabled()) {
        throw new PortalError('PORTAL_CHANGED', 'Recipient list has multiple pages; observe pagination before extending this adapter. No partial list was returned.');
      }
      const rows = table.getByRole('row').filter({ has: frame.getByRole('img', { name: 'detalle', exact: true }) });
      const count = await rows.count();
      if (count === 0) throw new PortalError('PORTAL_CHANGED', 'Recipient table contained no identifiable detail controls.');
      for (let index = 0; index < count; index++) {
        await (await requireUnique(rows.nth(index).getByRole('img', { name: 'detalle', exact: true }), 'recipient detail control')).click();
        const modal = await requireUnique(frame.locator('bci-wk-modal').filter({ hasText: 'Detalle del destinatario' }), 'recipient detail modal');
        const pairs = await modal.locator('.modal-row').evaluateAll(elements => elements.map(element => ({
          label: element.querySelector('.modal-row-title')?.textContent.trim() ?? '',
          value: element.querySelector('.modal-row-data')?.textContent.trim() ?? '',
        })));
        const labels = ['Nombre y apellido', 'Nombre corto (alias)', 'RUT', 'Correo electrónico', 'Banco', 'Número de cuenta'];
        if (pairs.length !== labels.length || labels.some(label => pairs.filter(pair => pair.label === label).length !== 1)) {
          throw new PortalError('PORTAL_CHANGED', 'Recipient detail fields changed. Inspect the detail modal before retrying.');
        }
        const values = labels.map(label => pairs.find(pair => pair.label === label)?.value ?? '');
        const [name = '', alias = '', rut = '', email = '', bank = '', accountNumber = ''] = values;
        if (!name || !rut || !bank || !accountNumber) throw new PortalError('PORTAL_CHANGED', 'Recipient details were incomplete.');
        result.push({ status, name, alias, rut, email, bank, accountNumber });
        await (await requireUnique(modal.getByRole('button', { name: 'close', exact: true }), 'recipient detail close control')).click();
        await modal.waitFor({ state: 'hidden', timeout: 30_000 });
      }
    }
    return result;
  }

  async discoverRecipientBanks(businessId: string): Promise<BusinessOption[]> {
    const recipients = await this.openRecipients(businessId);
    await (await requireUnique(recipients.getByRole('button', { name: 'Agregar destinatario', exact: true }), 'Agregar destinatario control')).click();
    const bank = await requireUnique(recipients.getByRole('combobox'), 'recipient bank selector');
    try {
      await recipients.waitForFunction(() => document.querySelectorAll('select option').length > 1, undefined, { timeout: 30_000 });
    } catch {
      throw new PortalError('PORTAL_CHANGED', 'The recipient bank catalog did not load. Inspect the recipient creation form before retrying.');
    }
    const options = await bank.locator('option').evaluateAll(elements => elements.map(element => ({
      id: (element as HTMLOptionElement).value,
      label: element.textContent.trim(),
    })).filter(option => option.id !== '%'));
    if (options.length === 0 || options.some(option => option.id === '' || option.label === '')
      || new Set(options.map(option => option.id)).size !== options.length) {
      throw new PortalError('PORTAL_CHANGED', 'The recipient bank catalog was incomplete or duplicated.');
    }
    return options;
  }

  private async fillRecipientCreation(input: RecipientCreation): Promise<Frame> {
    const banks = await this.discoverRecipientBanks(input.businessId);
    if (!banks.some(bank => bank.id === input.bankId)) throw new PortalError('INVALID_INPUT', 'Select a bank from destinatarios options.');
    const frame = await this.waitForFrame('fe-destinatarios-pyme');
    for (const [name, value] of [
      ['Ingresa el nombre y apellido', input.name], ['Ingresa un nombre corto', input.alias],
      ['Ingresa el RUT', input.rut], ['Ingresa el correo electrónico', input.email],
      ['Ingresa el n° de cuenta', input.accountNumber],
    ] as const) {
      await (await requireUnique(frame.getByRole('textbox', { name, exact: true }), 'recipient form field')).fill(value);
    }
    await (await requireUnique(frame.getByRole('combobox'), 'recipient bank selector')).selectOption(input.bankId);
    const favorite = await requireUnique(frame.getByRole('checkbox', { name: 'Incluir destinatario a Favoritos', exact: true }), 'favorite checkbox');
    if (await favorite.isChecked() !== input.favorite) await this.selectRecipientCheckbox(favorite);
    if (!await frame.getByRole('button', { name: 'Agregar destinatario', exact: true }).isEnabled()) {
      throw new PortalError('INVALID_INPUT', 'BCI did not enable recipient submission. Inspect the form validation; no write was submitted.');
    }
    return frame;
  }

  async prepareRecipientCreation(input: RecipientCreation): Promise<void> {
    await this.fillRecipientCreation(input);
  }

  async createRecipient(input: RecipientCreation, progress: RecipientProgress): Promise<void> {
    const frame = await this.fillRecipientCreation(input);
    try {
      await (await requireUnique(frame.getByRole('button', { name: 'Agregar destinatario', exact: true }), 'recipient submit control')).click();
      // Creation saves the recipient before opening automatic BciPass. The public
      // create operation ends with listing reconciliation; authorize owns phone approval.
      try {
        await frame.getByText('Autoriza Destinatarios con Bcipass', { exact: true })
          .or(frame.getByText('Ocurrió un problema', { exact: true }))
          .or(frame.getByText('Autorización exitosa', { exact: true }))
          .first().waitFor({ state: 'visible', timeout: 60_000 });
      } catch {
        throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'BCI did not reach the observed post-creation state. Run destinatarios list before any further submission.');
      }
      progress('verifying-created-recipient');
    } catch (error: unknown) {
      if (error instanceof PortalError) throw error;
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'Recipient submission may have reached BCI. Run destinatarios list before any further submission.');
    }
  }

  private async selectRecipientCheckbox(checkbox: Locator): Promise<void> {
    // Observed native checkbox is off-screen; its zero-height label paints a 24px square.
    const label = checkbox.locator('..').locator('label');
    if (await label.count() !== 1) throw new PortalError('PORTAL_CHANGED', 'Recipient checkbox label changed.');
    const geometry = await label.evaluate(element => {
      const style = getComputedStyle(element, '::before');
      return { width: style.width, height: style.height, left: style.left, top: style.top };
    });
    const box = await label.boundingBox();
    if (!box || geometry.width !== '24px' || geometry.height !== '24px' || geometry.left !== '0px' || geometry.top !== '0px') {
      throw new PortalError('PORTAL_CHANGED', 'Recipient checkbox geometry changed. Inspect the visible control before retrying.');
    }
    const previous = await checkbox.isChecked();
    await this.page.mouse.click(box.x + 12, box.y + 12);
    if (await checkbox.isChecked() === previous) throw new PortalError('PORTAL_CHANGED', 'Recipient checkbox did not change selection.');
  }

  private async openVerifiedRecipientRow(businessId: string, recipient: Recipient): Promise<{ frame: Frame; row: Locator }> {
    const frame = await this.openRecipients(businessId);
    await (await requireUnique(frame.getByRole('link', { name: recipient.status === 'pending' ? /^Por autorizar(?: \d+)?$/u : /^Autorizados$/u }), 'recipient status tab')).click();
    const row = await requireUnique(frame.getByRole('row').filter({ hasText: recipient.name }).filter({ has: frame.getByRole('img', { name: 'detalle', exact: true }) }), 'selected recipient row');
    await (await requireUnique(row.getByRole('img', { name: 'detalle', exact: true }), 'recipient detail control')).click();
    const modal = await requireUnique(frame.locator('bci-wk-modal').filter({ hasText: 'Detalle del destinatario' }), 'recipient detail modal');
    const pairs = await modal.locator('.modal-row').evaluateAll(elements => elements.map(element => [
      element.querySelector('.modal-row-title')?.textContent.trim() ?? '',
      element.querySelector('.modal-row-data')?.textContent.trim() ?? '',
    ]));
    const details: Record<string, string> = Object.fromEntries(pairs.map(pair => [pair[0] ?? '', pair[1] ?? ''] as const));
    if (details['RUT'] !== recipient.rut || details['Número de cuenta'] !== recipient.accountNumber
      || details['Banco'] !== recipient.bank || details['Nombre y apellido'] !== recipient.name
      || details['Nombre corto (alias)'] !== recipient.alias || details['Correo electrónico'] !== recipient.email) {
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'Recipient details changed before the operation; no write was submitted.', { recovery: { writeOutcome: 'not-sent' } });
    }
    await (await requireUnique(modal.getByRole('button', { name: 'close', exact: true }), 'recipient detail close control')).click();
    await modal.waitFor({ state: 'hidden', timeout: 30_000 });
    return { frame, row };
  }

  async deleteRecipient(businessId: string, recipient: Recipient): Promise<void> {
    const { frame, row } = await this.openVerifiedRecipientRow(businessId, recipient);
    await (await requireUnique(row.getByRole('img', { name: 'eliminar', exact: true }), 'recipient delete preview control')).click();
    const confirmation = await requireUnique(frame.getByRole('row').filter({
      has: frame.getByRole('button', { name: 'Eliminar', exact: true }),
    }), 'recipient delete confirmation');
    if (!hasExactRecipientDeleteQuestion(await confirmation.getByRole('paragraph').allInnerTexts(), recipient.name)) {
      throw new PortalError('PORTAL_CHANGED', 'The deletion question did not identify the exact recipient; no deletion was submitted.');
    }
    try {
      await (await requireUnique(confirmation.getByRole('button', { name: 'Eliminar', exact: true }), 'recipient delete submit control')).click();
      await row.waitFor({ state: 'hidden', timeout: 60_000 });
    } catch {
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'The deletion may have reached BCI. Inspect destinatarios list before another deletion; the command never resubmits.');
    }
  }

  async authorizeRecipient(businessId: string, recipient: Recipient, progress: RecipientProgress): Promise<void> {
    const { frame, row } = await this.openVerifiedRecipientRow(businessId, recipient);
    const checkbox = await requireUnique(row.getByRole('checkbox'), 'recipient checkbox');
    if (!await checkbox.isChecked()) await this.selectRecipientCheckbox(checkbox);
    const selected = frame.getByRole('row').filter({ has: frame.getByRole('checkbox', { checked: true }) })
      .filter({ has: frame.getByRole('img', { name: 'detalle', exact: true }) });
    if (await selected.count() !== 1 || !await checkbox.isChecked()) {
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'Exactly one recipient must be selected; no approval request was submitted.', { recovery: { writeOutcome: 'not-sent' } });
    }
    try {
      await (await requireUnique(frame.getByRole('button', { name: 'Autorizar', exact: true }), 'recipient authorization control')).click();
      await this.waitForRecipientAuthorization(frame, progress);
    } catch (error: unknown) {
      if (error instanceof PortalError) throw error;
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'Authorization may have reached BCI. Run destinatarios list before any further approval request.');
    }
  }

  private async waitForRecipientAuthorization(frame: Frame, progress: RecipientProgress): Promise<void> {
    const deadline = Date.now() + 300_000;
    let lastStage = '';
    // Observe this one live request. Never navigate or resubmit while the bank verifies it.
    while (Date.now() < deadline) {
      if (await frame.getByText('Autorización exitosa', { exact: true }).isVisible()) {
        progress('bank-success');
        return;
      }
      if (await frame.getByText('Ocurrió un problema', { exact: true }).isVisible()) {
        // Terminal bank error: the task reconciles the listing, since creation may persist.
        progress('bank-error');
        return;
      }
      const stage = await frame.getByText('Verificando BCIPass', { exact: true }).isVisible()
        ? 'verifying-bcipass' : await frame.getByText('Autoriza Destinatarios con Bcipass', { exact: true }).isVisible()
          ? 'awaiting-bcipass' : undefined;
      if (stage && stage !== lastStage) {
        lastStage = stage;
        progress(stage);
      }
      if (isExpiredSessionLocation(this.page.url())) throw new PortalError('SESSION_EXPIRED', 'The session expired during authorization. Reconcile recipients after explicit login; do not resubmit.', { recovery: { writeOutcome: 'may-have-applied' } });
      await this.page.waitForTimeout(1_000);
    }
    throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'BCI did not reach a recognized terminal result within five minutes. Run destinatarios list before another request; the phone approval alone is not proof of completion.');
  }

  private async openMovements(businessId: string): Promise<{ movements: Frame; business: BusinessOption }> {
    // Account discovery already opened this exact business; export from that verified view.
    if (this.activeMovements?.business.id === businessId
      && !this.activeMovements.movements.isDetached()
      && this.activeMovements.movements.url().includes('fe-oss-shell-mov-cuenta')) {
      return this.activeMovements;
    }
    const { movements, business } = await this.navigateToMovements(businessId);
    await requireBciPageState(this.page, 'accounts.options', 'movements', { stage: 'navigate' });
    this.activeMovements = { movements, business };
    return this.activeMovements;
  }

  /** Opens the movements frame with the observed waits; it never classifies, so observe mode can describe a changed page. */
  private async navigateToMovements(businessId: string): Promise<{ movements: Frame; business: BusinessOption }> {
    const { dashboard, business } = await this.openBusiness(businessId);
    const { movements } = await this.openMovementsFrom(dashboard);
    return { movements, business };
  }

  private async openMovementsFrom(dashboard: Frame): Promise<{ movements: Frame }> {
    const movementLink = dashboard.getByText('Mis Movimientos', { exact: false }).first();
    await movementLink.waitFor({ state: 'visible', timeout: 30_000 });
    await this.clickDashboardShortcut(movementLink, 'Mis Movimientos control');
    const movements = await this.waitForFrame('fe-oss-shell-mov-cuenta');
    await movements.waitForTimeout(8_000);
    return { movements };
  }

  private async currentAccounts(movements: Frame): Promise<AccountOption[]> {
    const labels = await movements.locator('fe-oss-widget-accounts-cartola h1').allTextContents();
    const accounts = labels.map((label) => ({
      id: label.replace(/\D/gu, ''),
      label: label.trim(),
    })).filter(({ id, label }) => /^\d{7,20}$/u.test(id) && label !== '');
    if (accounts.length === 0 || new Set(accounts.map(({ id }) => id)).size !== accounts.length) {
      throw new PortalError('PORTAL_CHANGED', 'The current account could not be identified uniquely.');
    }
    return accounts;
  }

  async discoverAccounts(businessId: string): Promise<AccountOption[]> {
    const { movements } = await this.openMovements(businessId);
    return this.currentAccounts(movements);
  }

  async downloadCartola(selection: CartolaSelection) {
    const { movements } = await this.openMovements(selection.businessId);
    const accounts = await this.currentAccounts(movements);
    if (accounts.length !== 1 || accounts[0]?.id !== selection.accountId) {
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'The selected account is not the current discovered account.', { recovery: { writeOutcome: 'not-sent' } });
    }
    await requireUnique(
      movements.locator('fe-oss-widget-accounts-cartola').filter({ hasText: selection.accountId }),
      'selected account widget',
    );
    const downloadButton = movements.getByRole('button', { name: /Descargar/iu }).first();
    try {
      await downloadButton.waitFor({ state: 'visible', timeout: 30_000 });
    } catch {
      throw new PortalError('CONTRACT_MISMATCH', 'Expected 1 visible download control in the movements frame, observed 0.', {
        recovery: { stage: 'download', lastCompletedStage: 'navigate', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.md#observed-flow', nextCommand: 'portales bci-pyme observe cartolas.download --profile <profile>' },
      });
    }
    await downloadButton.click();
    const option = await requireUniqueVisible(
      movements.getByText(/Descargar excel detallado/iu),
      'Excel detallado download option',
    );
    const [download] = await Promise.all([
      this.page.waitForEvent('download', { timeout: 120_000 }),
      option.click(),
    ]);
    const failure = await download.failure();
    if (failure !== null) {
      throw new PortalError(this.contextClosed ? 'BROWSER_LAUNCH_FAILED' : 'DOWNLOAD_INVALID', this.contextClosed
        ? 'The browser closed before the cartola download completed.'
        : failure === 'canceled' ? 'The cartola download was cancelled before completion.'
          : 'BCI did not complete the download.', {
        recovery: { stage: 'download', lastCompletedStage: 'navigate', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.md#observed-flow' },
      });
    }
    const path = join(this.downloadDirectory, `cartola-${randomUUID()}.xlsx`);
    await download.saveAs(path);
    const mediaType: SupportedDownloadMediaType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    return validateDownloadedFile(path, mediaType, undefined, detailedWorkbookLabels);
  }
}

/** A missing or expired session makes the selector serve a system-error page with HTTP 200 at its normal URL. */
async function requireNoSelectorSystemError(page: Page): Promise<void> {
  if (/vistaSelectorConvenio\.jsf/iu.test(page.url())
    && await page.getByText('Algo salió mal', { exact: true }).isVisible()) {
    throw new PortalError(
      'SESSION_EXPIRED',
      'BCI displayed its system-error page instead of the business selector, which it serves when the saved session is missing or expired. Run auth login explicitly once; if this page persists right after a successful login, check portal availability in the browser.',
      { recovery: { stage: 'session-check', contractRef: 'services/bci-pyme/docs/contracts/read-only-browser-flow.json#provider-error' } },
    );
  }
}

async function detectedStop(page: Page): Promise<PortalError | undefined> {
  if (/un momento|just a moment/iu.test(await page.title()) || /elige-metodo/iu.test(page.url())) {
    return new PortalError('ADDITIONAL_AUTH_REQUIRED', 'The login was stopped by an additional verification stage.');
  }
  const patterns: Array<[RegExp, 'ADDITIONAL_AUTH_REQUIRED' | 'ACCOUNT_BLOCKED' | 'RATE_LIMITED']> = [
    [/captcha|turnstile|c[oó]digo.*(seguridad|verificaci[oó]n)|segundo factor/iu, 'ADDITIONAL_AUTH_REQUIRED'],
    [/cuenta.*bloquead|acceso.*bloquead/iu, 'ACCOUNT_BLOCKED'],
    [/demasiados intentos|intenta m[aá]s tarde/iu, 'RATE_LIMITED'],
  ];
  for (const frame of page.frames()) {
    for (const [pattern, code] of patterns) {
      if (await frame.getByText(pattern).count() > 0) {
        return new PortalError(code, 'The login was stopped by a protected portal state.');
      }
    }
  }
  return undefined;
}

async function hasAuthenticatedShell(page: Page): Promise<boolean> {
  let controls = 0;
  for (const frame of page.frames()) {
    controls += await frame.getByRole('link', { name: 'Mis Movimientos', exact: true })
      .or(frame.getByRole('button', { name: 'Mis Movimientos', exact: true })).count();
  }
  return isAuthenticatedLocation(
    page.url(),
    page.frames().map((frame) => frame.url()),
    controls,
    await page.locator('tr').filter({ has: page.locator("a[id*='linkConvenio']") }).count(),
  );
}

/** Owns the complete observed login interaction; callers cannot select enrollment or retry it. */
export class PlaywrightBciLoginPortal implements LoginPortal {
  constructor(private readonly profile: string) {}

  async authenticate(
    credentials: BciCredentials,
    submitted: () => void,
    accepted: () => void,
  ): Promise<void> {
    const stateRoot = process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state');
    const dataRoot = process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
    const paths = privateBciPaths(this.profile, stateRoot, dataRoot);
    await mkdir(paths.profileDirectory, { recursive: true, mode: 0o700 });
    await chmod(paths.profileDirectory, 0o700);
    const context = await openBrowserSession(paths.profileDirectory, browserLaunchOptions(process.env.PORTALES_BROWSER_PROXY));
    let authenticationAccepted = false;
    let phase = 'public-navigation';
    try {
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(publicLoginUrl, { waitUntil: 'domcontentloaded' });
      const before = await detectedStop(page);
      if (before !== undefined) throw before;

      phase = 'optional-cookie-choice';
      await dismissOptionalBciCookies(page);
      phase = 'rut-discovery';
      const rut = await requireUnique(page.locator('#rut_aux'), 'RUT field');
      phase = 'rut-focus';
      await rut.click();
      phase = 'rut-entry';
      await rut.pressSequentially(credentials.rut);
      phase = 'password-discovery';
      const password = await requireUnique(page.locator("input[type='password']"), 'password field');
      phase = 'password-focus';
      await password.click();
      phase = 'password-entry';
      await password.pressSequentially(credentials.password);
      phase = 'submit-discovery';
      const enter = await requireUnique(page.getByRole('button', { name: /^ingresar$/iu }), 'INGRESAR button');
      // The consent SDK is asynchronous; handle a banner that appeared while fields were entered.
      phase = 'optional-cookie-choice';
      await dismissOptionalBciCookies(page);
      phase = 'native-submit';
      await submitObservedLogin(enter, submitted);
      phase = 'acceptance-check';

      const deadline = Date.now() + 60_000;
      let omittedDeviceRegistration = false;
      let probedAuthenticatedSession = false;
      while (Date.now() < deadline) {
        const pages = context.pages();
        for (const candidate of pages) {
          const stop = await detectedStop(candidate);
          if (stop !== undefined) throw stop;
          if (await hasAuthenticatedShell(candidate)) {
            authenticationAccepted = true;
            accepted();
            return;
          }
        }

        const relay = pages.find((candidate) => shouldProbeAuthenticatedSession(
          candidate.url(), probedAuthenticatedSession,
        ));
        if (relay !== undefined) {
          probedAuthenticatedSession = true;
          await relay.goto(businessSelectorUrl, { waitUntil: 'domcontentloaded' });
          continue;
        }

        if (!omittedDeviceRegistration) {
          const omitControls: Locator[] = [];
          for (const candidate of pages) {
            const omit = candidate.getByRole('button', { name: deviceOmitName });
            const count = await omit.count();
            for (let index = 0; index < count; index += 1) omitControls.push(omit.nth(index));
          }
          if (omitControls.length > 1) {
            throw new PortalError('PORTAL_CHANGED', 'The optional device-registration stage was ambiguous.');
          }
          if (omitControls.length === 1) {
            authenticationAccepted = true;
            accepted();
            await omitControls[0]?.click();
            omittedDeviceRegistration = true;
          }
        }
        await page.waitForTimeout(250);
      }
      throw new PortalError('REMOTE_STATE_AMBIGUOUS', 'The login result could not be verified safely.');
    } catch (error: unknown) {
      throw asPortalError(error).withRecovery({ nextAction: `BCI login stopped during ${phase}. Inspect this exact boundary without logging credentials, then check attemptsRemaining in auth breaker status before one more explicit login.` });
    } finally {
      try {
        if (authenticationAccepted) await saveBrowserSession(context, paths.profileDirectory);
      } finally {
        await context.close();
      }
    }
  }
}
