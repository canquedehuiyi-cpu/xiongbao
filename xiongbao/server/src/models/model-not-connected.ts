/*
 * 没有模型可调的那一轮说什么（F03）。单独一个文件、不引别的模块：额度那边（`quota/limits.ts`）要认出这个错误，
 * 又不该为此把模型库、各家 SDK 一起拉进来。判断本身在 `run-credential.ts`。
 */

/** 没有模型可调时这一轮说的话：中文、说下一步，不提环境变量（`xiongbao-copy`：页面上不讲内部名词）。 */
export const MODEL_NOT_CONNECTED_MESSAGE =
  "还没接入模型，员工没法回答。到 设置 › 员工与模型 接入一个模型再试。";

/** 对话事件流上 `RUN_ERROR` 的稳定代码，前端据此认出这一类。 */
export const MODEL_NOT_CONNECTED_CODE = "model_not_connected";

export class ModelNotConnectedError extends Error {
  readonly code = MODEL_NOT_CONNECTED_CODE;

  constructor() {
    super(MODEL_NOT_CONNECTED_MESSAGE);
    this.name = "ModelNotConnectedError";
  }
}
