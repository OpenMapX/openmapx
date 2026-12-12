import { permanentRedirect } from "next/navigation";

/** Diagnostics became Health; bookmarks and older links land on the new page. */
export default function Page(): never {
  permanentRedirect("/admin/system/health");
}
