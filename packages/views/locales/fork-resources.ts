import {
  mergeResources,
  type LocaleResources,
} from "@multica/core/i18n";

/** Materialize fork-owned copy into the upstream namespaces used by callers. */
export function materializeForkResources(
  resources: LocaleResources,
): LocaleResources {
  // Upstream wins collisions; fork-ui only fills keys absent upstream.
  const merged = mergeResources(
    resources["fork-ui"] ?? {},
    resources,
  ) as LocaleResources;
  const runtimes = resources.quota?.runtimes;
  const agents = resources["agent-config"]?.agents;
  return mergeResources(merged, {
    ...(runtimes ? { runtimes } : {}),
    ...(agents ? { agents } : {}),
  });
}
