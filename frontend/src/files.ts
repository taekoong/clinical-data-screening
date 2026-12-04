export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function fileStem(name: string) {
  return name.replace(/\.[^.]+$/, '')
}

// 코드를 적용한 파일 이름. R 코드가 이 이름의 엑셀을 읽는다
export function analysisFileName(name: string) {
  return `${fileStem(name).replace(/_analysis$/, '')}_analysis.xlsx`
}

// 읽을 수 없는 파일이면 이유와 해결 방법을, 괜찮으면 null을 돌려준다 (.xlsx는 zip이라 PK로 시작한다)
export function fileProblem(bytes: ArrayBuffer): string | null {
  const head = [...new Uint8Array(bytes.slice(0, 4))]
  const startsWith = (...codes: number[]) => codes.every((code, i) => head[i] === code)
  if (startsWith(0x50, 0x4b)) return null
  // 암호를 건 .xlsx와 예전 형식(.xls)은 둘 다 이 네 바이트로 시작한다
  if (startsWith(0xd0, 0xcf, 0x11, 0xe0))
    return '암호가 걸려 있거나 예전 형식(.xls)인 파일입니다. 엑셀에서 열어 [파일 > 정보 > 통합 문서 보호 > 암호 설정]의 암호를 지우고, [다른 이름으로 저장]에서 .xlsx로 저장한 뒤 다시 올려 주세요.'
  return '엑셀(.xlsx) 파일이 아니거나 보안 프로그램(DRM)으로 잠긴 파일입니다. 보안을 해제하거나, 엑셀에서 열어 .xlsx로 다시 저장한 뒤 올려 주세요.'
}

export function readJsonFile(file: File): Promise<unknown> {
  return file.text().then((text) => JSON.parse(text))
}

// Python 오류는 traceback 전체가 오므로 마지막 줄(실제 오류 내용)만 보여 준다
export function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  const lines = message.split('\n').map((line) => line.trim()).filter(Boolean)
  return lines.at(-1) ?? message
}
