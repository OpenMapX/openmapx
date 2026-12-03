export function isPrivatePackagePath(path) {
  return (
    (/(?:^|\/)src(?:\/|$)/.test(path) &&
      !/^package\/templates\/(?:provider|engine|overlay)\/src\//.test(path)) ||
    /(?:^|\/)(?:node_modules|\.env[^/]*)(?:\/|$)/.test(path)
  );
}
