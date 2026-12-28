export interface ManagedPlaywrightStatus {
  supported: boolean;
  platform: string;
  architecture: string;
  nodeVersion: string;
  available: boolean;
  healthy: boolean;
  enabled: boolean;
  installed: boolean;
  installationPresent: boolean;
  browserReady: boolean;
  version: string | null;
  browser: 'chromium';
  browserRevision: string;
  browserPath: string | null;
  browserExecutable: string | null;
  reason: string | null;
  settingsValid: boolean;
  removalPending: boolean;
  warning: string | null;
}

export interface ManagedPlaywrightHealth extends Omit<
  ManagedPlaywrightStatus,
  'browserPath' | 'browserExecutable'
> {}

export interface ManagedPlaywrightLaunchOptions {
  headless?: boolean;
  timeout?: number;
}

export interface ManagedPlaywrightContextOptions {
  acceptDownloads?: boolean;
  baseURL?: string;
  locale?: string;
  permissions?: string[];
  timezoneId?: string;
  viewport?: {
    width: number;
    height: number;
  } | null;
}

export interface ManagedPlaywrightBrowserContext {
  newPage(): Promise<ManagedPlaywrightPage>;
  newCDPSession(page: ManagedPlaywrightPage): Promise<ManagedPlaywrightCDPSession>;
  close(options?: { reason?: string }): Promise<void>;
}

export interface ManagedPlaywrightPage {
  close(options?: { reason?: string }): Promise<void>;
}

export interface ManagedPlaywrightCDPSession {
  on(event: string, listener: (params: any) => void): unknown;
  send(method: string, params?: object): Promise<any>;
  detach(): Promise<void>;
}

export interface ManagedPlaywrightBrowser {
  once(event: 'disconnected', callback: () => void): unknown;
  newContext(options?: ManagedPlaywrightContextOptions): Promise<ManagedPlaywrightBrowserContext>;
  close(options?: { reason?: string }): Promise<void>;
}

export interface ManagedPlaywrightSessionContext {
  project?: string;
  taskId?: string | null;
  runId?: string | null;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
}

export interface ManagedPlaywrightBrowserSession {
  browser: ManagedPlaywrightBrowser;
  signal: AbortSignal;
  close(): Promise<void>;
  touch(): void;
  closed: Promise<void>;
}

export interface ManagedPlaywrightResolver extends ManagedPlaywrightStatus {
  packageEntry: string;
  browserPath: string;
  launchInputs: Readonly<{
    executablePath: string;
    chromiumSandbox: true;
  }>;
  launch(
    options?: ManagedPlaywrightLaunchOptions,
    context?: ManagedPlaywrightSessionContext,
  ): Promise<ManagedPlaywrightBrowserSession>;
}

export interface ManagedPlaywrightStatusReaderOptions {
  installRoot: string;
  activeDir: string;
  removalMarker: string;
  platformSupport: () => ManagedPlaywrightPlatformSupport;
  readManifest: (root?: string) => Record<string, unknown> | null;
  readManagedEnablement: (root: string) => boolean | null;
}

export interface ManagedPlaywrightPlatformSupport {
  supported: boolean;
  platform: string;
  architecture: string;
  nodeVersion: string;
  reason: string | null;
}
