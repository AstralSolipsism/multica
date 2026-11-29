import {
  mergeResources,
  type LocaleResources,
} from "@multica/core/i18n";

/** Materialize fork-owned copy into the upstream namespaces used by callers. */
export function materializeForkResources(
  resources: LocaleResources,
): LocaleResources {
  const merged = mergeResources(resources, resources["fork-ui"] ?? {});
  const runtimes = resources.quota?.runtimes;
  const agents = resources["agent-config"]?.agents;
  return mergeResources(merged, {
    ...(runtimes ? { runtimes } : {}),
    ...(agents ? { agents } : {}),
  });
}
