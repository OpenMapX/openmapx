import { MAX_SAVED_LIST_JSON_BYTES } from "../utils/savedLists";
import { MAX_PUBLIC_SHARE_JSON_BYTES, sharingOperations } from "./contracts/sharing";
import { createOperationBinder } from "./operation-transport";

export type { OperationRequestOptions } from "./operation-transport";
export { unwrapOperationResponse as unwrapSharingResponse } from "./operation-transport";

export const bindSharingOperation = createOperationBinder(sharingOperations, {
  resolvePublicShare: MAX_PUBLIC_SHARE_JSON_BYTES,
  listReceivedListPlaces: MAX_SAVED_LIST_JSON_BYTES,
});
