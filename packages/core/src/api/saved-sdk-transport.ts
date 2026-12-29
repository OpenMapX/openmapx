import { MAX_SAVED_FILE_BYTES, MAX_SAVED_LIST_JSON_BYTES } from "../utils/savedLists";
import { savedOperations } from "./contracts/saved";
import { createOperationBinder } from "./operation-transport";

export type { OperationRequestOptions } from "./operation-transport";
export { unwrapOperationResponse as unwrapSavedResponse } from "./operation-transport";
export const bindSavedOperation = createOperationBinder(
  savedOperations,
  { listSavedListPlaces: MAX_SAVED_LIST_JSON_BYTES },
  { exportSavedList: MAX_SAVED_FILE_BYTES },
);
