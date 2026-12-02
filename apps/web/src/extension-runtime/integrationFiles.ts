/** `<apiBase>/api/integration-files/<id>/<digest>`; an empty base stays same-origin. */
export function integrationFilesBase(apiBase: string, id: string, digest: string): string {
  return `${apiBase.replace(/\/+$/, "")}/api/integration-files/${id}/${digest}`;
}
