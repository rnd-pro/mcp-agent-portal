import { configureLocalization } from 'symbiote-ui/locale';
import { tPortal } from '../../common/localization.js';

const labels = {
  intake: ['Inbox / Workspace Coordinator triage', 'Входящие / Разбор координатора',
    'Entrada / Clasificación del coordinador del espacio de trabajo'],
  accept: ['Owner handoff', 'Передача владельцу', 'Entrega al responsable'],
  main: ['Workspace Coordinator', 'Координатор', 'Coordinador del espacio de trabajo'],
  orchestrator: ['Project Orchestrator', 'Оркестратор', 'Orquestador del proyecto'],
  project: ['Project', 'Проект', 'Proyecto'],
  triage: ['Triage', 'Разбор', 'Clasificación'],
  handoff: ['Handoff', 'Передача', 'Entrega'],
  delegation: ['Delegation', 'Делегирование', 'Delegación'],
  consultation: ['Consultation', 'Консультация', 'Consulta'],
  dependency: ['Dependency', 'Зависимость', 'Dependencia'],
  approval: ['Approval', 'Согласование', 'Aprobación'],
  session: ['Session', 'Сессия', 'Sesión'],
  diagnostics: ['Workspace Coordinator diagnostics', 'Диагностика координатора',
    'Diagnóstico del coordinador del espacio de trabajo'],
  reflection: ['Reflection', 'Рефлексия', 'Reflexión'],
  closeDiagnostics: ['Close diagnostics', 'Закрыть диагностику', 'Cerrar diagnóstico'],
  diagnosticUnavailable: [
    'No active local diagnostic session available.', 'Нет активной локальной сессии диагностики.',
    'No hay una sesión local de diagnóstico activa.',
  ],
  run: ['Run', 'Запуск', 'Ejecución'],
  task: ['Task', 'Задача', 'Tarea'],
  card: ['Card', 'Карточка', 'Tarjeta'],
  agent: ['Agent', 'Агент', 'Agente'],
  tool: ['Tool', 'Инструмент', 'Herramienta'],
  memory: ['Team Memory', 'Team Memory', 'Team Memory'],
  mcp: ['MCP', 'MCP', 'MCP'],
  operation: ['Operation', 'Операция', 'Operación'],
  waiting: ['Waiting', 'Ожидание', 'En espera'],
  role: ['Role', 'Роль', 'Rol'],
  peak: ['Peak', 'Пик', 'Máximo'],
  select: ['Inspect node', 'Выбрать узел', 'Inspeccionar nodo'],
  recent: ['Live and recent', 'Текущие и недавние', 'En curso y recientes'],
  active: ['Live only', 'Только текущие', 'Solo en curso'],
  filter: ['Filter activity', 'Фильтр активности', 'Filtrar actividad'],
  collapse: [
    'Hide tools and operations', 'Скрыть инструменты и операции', 'Ocultar herramientas y operaciones',
  ],
  follow: ['Follow activity', 'Следить за активностью', 'Seguir actividad'],
  zoomIn: ['Zoom in', 'Увеличить', 'Acercar'],
  zoomOut: ['Zoom out', 'Уменьшить', 'Alejar'],
  fullscreen: ['Full screen', 'Во весь экран', 'Pantalla completa'],
  offline: ['Reconnecting…', 'Восстанавливаем связь…', 'Reconectando…'],
  hostError: ['Host data unavailable', 'Нет данных хоста', 'Datos del host no disponibles'],
  noTarget: ['No matching activity', 'Активность не найдена', 'No se encontró actividad'],
  error: ['Graph unavailable. Reload the panel.', 'Граф недоступен. Обновите панель.',
    'Grafo no disponible. Vuelve a cargar el panel.'],
};

configureLocalization({
  messages: Object.fromEntries(['en', 'ru', 'es'].map((locale, index) => [
    locale,
    Object.fromEntries(Object.entries(labels).map(([id, values]) =>
      [`portal.liveGraph.${id}`, values[index]])),
  ])),
});

/**
 * @param {string} id
 * @returns {string}
 */
export function graphText(id) {
  return tPortal(`liveGraph.${id}`);
}
