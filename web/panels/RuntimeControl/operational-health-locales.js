import { configureLocalization } from 'symbiote-ui/locale';

const labels = {
  en: {
    title: 'Work health', count: 'Showing {shown} of {total}', empty: 'No work health entries.',
    unavailable: 'Work health is unavailable.', state: 'State', owner: 'Current owner',
    wait: 'Wait reason', action: 'Recovery action', active: 'Active', waiting: 'Waiting',
    process_failure: 'Worker process exited', verification_unavailable: 'Verification unavailable',
    rework: 'Rework requested', pending_reconciliation: 'Pending reconciliation',
    read_delivery_receipt: 'Read delivery receipt', board_reconcile: 'Board reconciliation',
    review_evidence: 'Review evidence', revise_work: 'Revise work', lease_expired: 'Lease expired',
    delivery_unconfirmed: 'Delivery unconfirmed', human: 'Human decision', hold: 'Owner action',
    dependency: 'Dependency', capacity: 'Capacity', backoff: 'Retry delay', return: 'Queued return',
    paused: 'Paused', run_error: 'Run recovery', audit_hold: 'Audit hold',
    commit_decision: 'Commit decision', human_reply: 'Human reply', owner_action: 'Owner action',
    upstream_release: 'Upstream release', resume: 'Resume', timer: 'Timer', review: 'Review',
    worker_exited: 'Worker exited',
  },
  ru: {
    title: 'Состояние работ', count: 'Показано {shown} из {total}', empty: 'Записей о состоянии работ нет.',
    unavailable: 'Состояние работ недоступно.', state: 'Состояние', owner: 'Текущий владелец',
    wait: 'Причина ожидания', action: 'Действие восстановления', active: 'В работе', waiting: 'Ожидание',
    process_failure: 'Процесс исполнителя завершился', verification_unavailable: 'Проверка недоступна',
    rework: 'Запрошена доработка', pending_reconciliation: 'Ожидает сверки',
    read_delivery_receipt: 'Прочитать подтверждение доставки', board_reconcile: 'Сверка доски',
    review_evidence: 'Изучить подтверждения', revise_work: 'Доработать работу', lease_expired: 'Аренда истекла',
    delivery_unconfirmed: 'Доставка не подтверждена', human: 'Решение человека', hold: 'Действие владельца',
    dependency: 'Зависимость', capacity: 'Ресурсы', backoff: 'Задержка повтора', return: 'Возврат в очереди',
    paused: 'Приостановлено', run_error: 'Восстановление запуска', audit_hold: 'Ожидание аудита',
    commit_decision: 'Решение о коммите', human_reply: 'Ответ человека', owner_action: 'Действие владельца',
    upstream_release: 'Завершение зависимости', resume: 'Продолжить', timer: 'Таймер', review: 'Проверка',
    worker_exited: 'Исполнитель завершился',
  },
  es: {
    title: 'Estado del trabajo', count: 'Se muestran {shown} de {total}', empty: 'No hay entradas de estado.',
    unavailable: 'El estado del trabajo no está disponible.', state: 'Estado', owner: 'Responsable actual',
    wait: 'Motivo de espera', action: 'Acción de recuperación', active: 'Activo', waiting: 'En espera',
    process_failure: 'El proceso del ejecutor terminó', verification_unavailable: 'Verificación no disponible',
    rework: 'Se solicitó una revisión', pending_reconciliation: 'Pendiente de conciliación',
    read_delivery_receipt: 'Leer el comprobante de entrega', board_reconcile: 'Conciliar el tablero',
    review_evidence: 'Revisar las evidencias', revise_work: 'Revisar el trabajo', lease_expired: 'Arrendamiento vencido',
    delivery_unconfirmed: 'Entrega sin confirmar', human: 'Decisión humana', hold: 'Acción del responsable',
    dependency: 'Dependencia', capacity: 'Capacidad', backoff: 'Espera para reintentar', return: 'Respuesta en cola',
    paused: 'Pausado', run_error: 'Recuperación de ejecución', audit_hold: 'Espera de auditoría',
    commit_decision: 'Decisión de commit', human_reply: 'Respuesta humana', owner_action: 'Acción del responsable',
    upstream_release: 'Liberación de dependencia', resume: 'Reanudar', timer: 'Temporizador', review: 'Revisión',
    worker_exited: 'El ejecutor terminó',
  },
};

let messages = Object.fromEntries(Object.entries(labels).map(([locale, entries]) => [
  locale,
  Object.fromEntries(Object.entries(entries).map(([key, value]) => [`portal.operationalHealth.${key}`, value])),
]));

configureLocalization({ messages });
