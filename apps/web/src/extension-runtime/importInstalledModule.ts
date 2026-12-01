export async function importInstalledModule(url: string): Promise<unknown> {
  await import("./sharedModules");
  return import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url);
}
