// ЗАГЛУШКА модуля групп: реальное подключение ко второму проекту (grup-6745c) отключено.
// Интерфейс сохранён, чтобы остальной код работал без изменений.
// Вернуть оригинал — восстановить этот файл из истории репозитория (git).

import { state } from "./state.js";

let retryPass = null;

export function groupsErrText(e) {
  return "Группы временно отключены (заглушка).";
}

export async function connectGroups(me, pass) {
  state.gUid = null;
  retryPass = null;
  return { ok: true };
}

export async function reconnectGroups(me) {
  return { ok: false, error: "Группы временно отключены (заглушка)." };
}

export async function syncPerson(me) {
  // намеренно пусто: state.gUid всегда null, вызовы никуда не уходят
}

export async function disconnectGroups() {
  state.gUid = null;
  retryPass = null;
}
