/** Narrow, runtime-neutral legal-page utilities safe in server and client components. */

export {
  type PrivacyNotice,
  type PrivacyNoticeParagraph,
  parsePrivacyNotice,
} from "./privacy/notice";
export { sectionSlug } from "./utils/sectionSlug";
