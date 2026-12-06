import {
  mergeResources,
  type LocaleResources,
} from "@multica/core/i18n";
import resources from "../pt-BR";
import brandOverrides from "../brand/pt-BR.json";

// The effective pt-BR bundle — raw namespaces under the Labrastro brand
// overlay — as a single shared module so the aggregate index and the web's
// per-locale chunks hand consumers the identical object.

const effective: LocaleResources = mergeResources(resources, brandOverrides);

export default effective;
