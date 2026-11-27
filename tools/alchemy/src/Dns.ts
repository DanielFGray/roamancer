/**
 * The DNS records of the Cloudflare zones a platform cartridge keeps, as its `dns` entry
 * (`platform/dns/cartridge.json` in the installation's site folder, which holds the records
 * because they name its zones; this repository ships none). Each record becomes one
 * `Cloudflare.DNS.Record`, and the first deploy adopts a record that already exists as it is
 * (docs/design/static-site-placement.md). A record changes by editing its row.
 *
 * A row repeats what its zone holds, so the deploy that adopts it changes nothing at Cloudflare:
 * `content` is the stored text (a TXT value keeps its quotes, a split DKIM key its two quoted
 * parts). `comment` defaults to the empty string because the provider otherwise writes
 * "Managed by Alchemy (...)" on adoption.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { adopt } from "alchemy/AdoptPolicy";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";

const common = {
  // Names the row inside its zone. It stays when the row's other fields change, so an edit
  // updates the record where a changed id would replace it.
  id: S.String.check(S.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  // The fully qualified name, as Cloudflare lists it.
  name: S.String.check(S.isPattern(/^(\*\.)?[a-z0-9_][a-z0-9_.-]*$/)),
  content: S.String,
  // 1 is Cloudflare's "automatic".
  ttl: S.Number.check(S.isInt(), S.isGreaterThan(0)).pipe(
    S.withDecodingDefaultKey(Effect.succeed(1)),
  ),
  proxied: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
  comment: S.String.pipe(S.withDecodingDefaultKey(Effect.succeed(""))),
};

/** One record. An MX record has a priority; no other type does. */
export const DnsRecord = S.Union([
  S.Struct({ ...common, type: S.Literals(["A", "AAAA", "CNAME", "TXT"]) }),
  S.Struct({ ...common, type: S.Literal("MX"), priority: S.Number.check(S.isInt()) }),
]);
export type DnsRecord = typeof DnsRecord.Type;

export const DnsZone = S.Struct({
  name: S.String.check(S.isPattern(/^[a-z0-9][a-z0-9.-]*\.[a-z]+$/)),
  records: S.NonEmptyArray(DnsRecord),
});

/** The cartridge's `dns` entry. */
export const DnsEntry = S.Struct({ zones: S.NonEmptyArray(DnsZone) });
export type DnsEntry = typeof DnsEntry.Type;

/** What the stack declares for one record. */
export interface DnsRecordProps {
  readonly zone: string;
  readonly record: DnsRecord;
}

/** The resource id of a record: unique across zones. */
export const resourceId = ({ zone, record }: DnsRecordProps) => `dns-${zone}-${record.id}`;

/** One record per row, zones in order. */
export const records = (entry: DnsEntry): ReadonlyArray<DnsRecordProps> =>
  entry.zones.flatMap(({ name, records }) => records.map((record) => ({ zone: name, record })));

/**
 * The Cloudflare record for one row, its zone looked up by name. Adoption is on because the first
 * plan finds every record already there, and the stage's arguments carry no `--adopt`; it applies
 * only to a record without state.
 */
export const declareRecord = (id: string, { zone, record }: DnsRecordProps) => {
  const base = {
    zoneId: Cloudflare.Zone.Zone.lookup({ name: zone }).zoneId,
    name: record.name,
    ttl: record.ttl,
    proxied: record.proxied,
    comment: record.comment,
  };
  return (
    record.type === "MX"
      ? Cloudflare.DNS.Record(id, {
          ...base,
          type: "MX",
          content: record.content,
          priority: record.priority,
        })
      : Cloudflare.DNS.Record(id, { ...base, type: record.type, content: record.content })
  ).pipe(adopt(true));
};
