/// <reference lib="webworker" />
import type { PyodideInterface } from "pyodide";
import validatorSource from "../../../backend/src/validator.py?raw";
import rulesSource from "../../../backend/src/rules.py?raw";
import inspectorSource from "../../../backend/src/inspector.py?raw";
import screeningSource from "../../../backend/src/screening.py?raw";
import editorSource from "../../../backend/src/editor.py?raw";
import variablesSource from "../../../backend/src/variables.py?raw";
import auditSource from "../../../backend/src/audit.py?raw";
import webApiSource from "./web_api.py?raw";
import type { WorkerRequest, WorkerResponse } from "./protocol";

const PYTHON_MODULES: Record<string, string> = {
  validator: validatorSource,
  rules: rulesSource,
  inspector: inspectorSource,
  screening: screeningSource,
  editor: editorSource,
  audit: auditSource,
  variables: variablesSource,
  web_api: webApiSource,
};

let pyodide: PyodideInterface | null = null;

function post(message: WorkerResponse, transfer: Transferable[] = []) {
  self.postMessage(message, transfer);
}

async function init(indexURL: string) {
  post({ type: "progress", message: "Python 실행 환경을 불러오는 중…" });
  const { loadPyodide } = await import(
    /* @vite-ignore */ `${indexURL}pyodide.mjs`
  );
  const instance: PyodideInterface = await loadPyodide({ indexURL });

  post({
    type: "progress",
    message: "데이터 분석 패키지(pandas)를 불러오는 중…",
  });
  const extraWheels: string[] = await (
    await fetch(`${indexURL}extra-wheels.json`)
  ).json();
  await instance.loadPackage(
    ["pandas", ...extraWheels.map((file) => indexURL + file)],
    {
      messageCallback: () => {},
    },
  );

  for (const [name, source] of Object.entries(PYTHON_MODULES)) {
    instance.FS.writeFile(`/home/pyodide/${name}.py`, source);
  }
  instance.runPython("import web_api");
  pyodide = instance;
}

function call(name: string, ...args: unknown[]) {
  if (!pyodide) throw new Error("Python 엔진이 아직 준비되지 않았습니다.");
  const fn = pyodide.globals.get("web_api")[name];
  return fn(...args);
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;

  try {
    switch (request.type) {
      case "init":
        await init(request.indexURL);
        post({ type: "ready" });
        return;

      case "inspect":
        post({
          type: "result",
          id: request.id,
          value: JSON.parse(
            call("api_inspect", request.data, request.sheet ?? ""),
          ),
        });
        return;

      case "describe":
        post({
          type: "result",
          id: request.id,
          value: JSON.parse(
            call(
              "api_describe",
              request.data,
              request.sheet,
              JSON.stringify(request.variables),
              JSON.stringify(request.rules),
              request.excludeOutOfRange,
            ),
          ),
        });
        return;

      case "exportVariables": {
        const file: Uint8Array = call(
          "api_export_variables",
          request.data,
          request.sheet,
          JSON.stringify(request.variables),
          JSON.stringify(request.plan),
          request.includeData,
          JSON.stringify(request.rules),
          request.excludeOutOfRange,
          JSON.stringify(request.author),
          request.rawSheet,
          JSON.stringify(request.variableLabels),
        );
        post({ type: "result", id: request.id, value: file }, [
          file.buffer as ArrayBuffer,
        ]);
        return;
      }

      case "previewRecode":
        post({
          type: "result",
          id: request.id,
          value: JSON.parse(
            call(
              "api_preview_recode",
              request.data,
              request.sheet,
              request.column,
              request.source,
              request.target,
            ),
          ),
        });
        return;

      case "validateRules":
        post({
          type: "result",
          id: request.id,
          value: JSON.parse(
            call("api_validate_rules", JSON.stringify(request.rules)),
          ),
        });
        return;

      case "screen": {
        const rulesJson = request.rules ? JSON.stringify(request.rules) : "";
        const payload = JSON.parse(
          call("api_screen", request.data, rulesJson, request.sheet ?? ""),
        );

        if (payload.rule_errors) {
          post({
            type: "result",
            id: request.id,
            value: { ok: false, ruleErrors: payload.rule_errors },
          });
          return;
        }

        const report: Uint8Array = call("api_last_report");
        post(
          {
            type: "result",
            id: request.id,
            value: { ok: true, result: { ...payload, report } },
          },
          [report.buffer as ArrayBuffer],
        );
        return;
      }

      case "applyEdits": {
        const edited: Uint8Array = call(
          "api_apply_edits",
          request.data,
          request.sheet,
          JSON.stringify(request.edits),
          request.changedAt,
          request.changedBy,
          request.fileName,
        );
        post({ type: "result", id: request.id, value: edited }, [
          edited.buffer as ArrayBuffer,
        ]);
        return;
      }

      case "exportAnalysis": {
        const file: Uint8Array = call(
          "api_export_analysis",
          request.data,
          request.sheet,
          JSON.stringify(request.codebook),
          JSON.stringify(request.author),
          JSON.stringify(request.missingFill),
          request.fileName,
        );
        post({ type: "result", id: request.id, value: file }, [
          file.buffer as ArrayBuffer,
        ]);
        return;
      }

      case "restoreHeaders": {
        const file: Uint8Array = call("api_restore_headers", request.data);
        post({ type: "result", id: request.id, value: file }, [
          file.buffer as ArrayBuffer,
        ]);
        return;
      }

      case "readCodebook":
        post({
          type: "result",
          id: request.id,
          value: JSON.parse(call("api_read_codebook", request.data)),
        });
        return;

      case "rScript":
        post({
          type: "result",
          id: request.id,
          value: call(
            "api_r_script",
            request.fileName,
            JSON.stringify(request.codebook),
            request.sheet ?? "",
            JSON.stringify(request.variableLabels),
            JSON.stringify(request.columns),
          ),
        });
        return;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (request.type === "init") post({ type: "failed", message });
    else post({ type: "error", id: request.id, message });
  }
};
