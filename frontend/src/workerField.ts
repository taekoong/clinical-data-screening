// 화면 오른쪽 위 [작업자] 칸. 이름이 없어 멈췄을 때 바로 입력할 수 있게 커서를 옮긴다
export const WORKER_INPUT_ID = "worker-name";

export function focusWorker() {
  document.getElementById(WORKER_INPUT_ID)?.focus();
}
