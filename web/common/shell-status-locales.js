// Text of the shell status area (pg-live-status). The keys are read with tPortal('shell.*').
export const SHELL_STATUS_LOCALE_MESSAGES = Object.freeze({
  en: {
    'portal.shell.instances.failed': 'Could not load the running MCP servers: {error}',
    'portal.shell.instances.timeout': 'The running MCP servers did not load in time.',
  },
  ru: {
    'portal.shell.instances.failed': 'Не удалось загрузить запущенные MCP-серверы: {error}',
    'portal.shell.instances.timeout': 'Запущенные MCP-серверы не загрузились вовремя.',
  },
  es: {
    'portal.shell.instances.failed': 'No se pudieron cargar los servidores MCP en ejecución: {error}',
    'portal.shell.instances.timeout': 'Los servidores MCP en ejecución no se cargaron a tiempo.',
  },
});
