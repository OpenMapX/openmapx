import { accountSessionOperations } from "./contracts/account-sessions";
import { createOperationBinder } from "./operation-transport";

export type { OperationRequestOptions } from "./operation-transport";
export { unwrapOperationResponse as unwrapAccountSessionResponse } from "./operation-transport";
export const bindAccountSessionOperation = createOperationBinder(accountSessionOperations);
