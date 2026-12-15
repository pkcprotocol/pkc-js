// Dependency-free on purpose: imported from publications, communities and the RPC server alike.

// pkc-logger rejects a tag whose value is an empty string (child() and setTags() throw), and leaves a key whose value
// is undefined off the line. Tags are read from fields a remote party can set, some of them before the record is
// validated (a challenge request's publication), so an empty string is turned into undefined here: a log tag must never
// be the reason a record fails to load or an exchange ends without its verification (issue #539).
export function omitEmptyLogTags(tags: Record<string, string | undefined>): Record<string, string | undefined> {
    const nonEmpty: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(tags)) nonEmpty[key] = typeof value === "string" && value.length > 0 ? value : undefined;
    return nonEmpty;
}
