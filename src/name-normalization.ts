import { isStringDomain } from "./domain-util.js";
import type { NameResolverInterface } from "./schema.js";

// A name is valid only in its normalized form, and pkc-js compares names as exact strings. What "normalized" means is
// defined by the naming system of the TLD (ENSIP-15 for .bso), so only a resolver can tell: pkc-js holds no
// normalization of its own and never rewrites a name, it only tests `normalize(name) === name`. Issue #673.

export type NameNormalizationProblem = {
    // The spelling the resolver would accept, to offer to whoever typed the name. Absent when the name has no
    // normalized spelling at all (a character the naming system disallows).
    normalizedName?: string;
};

// Whether `nameResolver`, which can resolve `name`, accepts its spelling. A resolver must not be asked to resolve a
// name it does not accept: it throws, and a throw from resolve() means "the resolver failed, ask again later".
export function isNameNormalizedForResolver({ name, nameResolver }: { name: string; nameResolver: NameResolverInterface }): boolean {
    try {
        return nameResolver.normalize({ name }) === name;
    } catch {
        return false;
    }
}

// The problem with the spelling of `name`, or undefined when it is normalized. Also undefined when `name` is not a
// domain name, and when no configured resolver can resolve it: there is then no definition of normalized to apply,
// and such a name can not be verified by this node anyway (an RPC client holds no resolvers, its server does).
export function findNameNormalizationProblem({
    name,
    nameResolvers
}: {
    name: string;
    nameResolvers: NameResolverInterface[] | undefined;
}): NameNormalizationProblem | undefined {
    if (!nameResolvers || !isStringDomain(name)) return undefined;
    for (const nameResolver of nameResolvers) {
        if (!nameResolver.canResolve({ name })) continue;
        let normalizedName: string | undefined;
        try {
            normalizedName = nameResolver.normalize({ name });
        } catch {
            return {};
        }
        if (normalizedName !== name) return { normalizedName };
    }
    return undefined;
}
