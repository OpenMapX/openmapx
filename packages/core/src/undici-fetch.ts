import {
  FormData as UndiciFormData,
  Headers as UndiciHeaders,
  Request as UndiciRequest,
  Response as UndiciResponse,
  fetch as undiciFetch,
} from "undici";

// Node's bundled Undici only gets fixes with a Node release. Keep fetch on the
// standalone implementation, which is updated on its own, and the related
// classes with it, because Requests from the two are not interchangeable.
globalThis.fetch = undiciFetch as unknown as typeof globalThis.fetch;
globalThis.FormData = UndiciFormData as unknown as typeof globalThis.FormData;
globalThis.Headers = UndiciHeaders as unknown as typeof globalThis.Headers;
globalThis.Request = UndiciRequest as unknown as typeof globalThis.Request;
globalThis.Response = UndiciResponse as unknown as typeof globalThis.Response;
