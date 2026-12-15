---
description: Any list that searches assets must go through the shared asset search, never a hand-written `contains` block
paths:
  - "apps/webapp/app/modules/**/*.ts"
  - "apps/webapp/app/routes/**/*.{ts,tsx}"
---

# Asset Lists Use The Shared Asset Search

A search box over assets reads the same input everywhere: a comma means "any
of these" (`220,229`), and a term matches name, description, QR id, barcodes,
tags, category, location, custodian and custom fields. That lives in one place,
`~/modules/asset/search.server` (`splitAssetSearchTerms`) and
`~/modules/asset/search-ids.server` (`resolveAssetSearchIds`).

A hand-written `OR: [{ title: { contains } }, ...]` block searches fewer fields
and ignores commas. It still returns rows, so no check or test notices.

```ts
// ❌ Bad: one literal term, a handful of fields
where.OR = [
  { title: { contains: search, mode: "insensitive" } },
  { qrCodes: { some: { id: { contains: search, mode: "insensitive" } } } },
];

// ✅ Good: the shared search, then narrow to this list's own assets
const terms = splitAssetSearchTerms(search);
const ids = terms.length
  ? await resolveAssetSearchIds({ organizationId, terms, custodySearchScope })
  : []; // typed input with no term matches nothing
where.id = { in: listAssetIds.filter((id) => ids.includes(id)) };
```

`getAssets` / `buildAssetListWhere` lists get this already. Build the scope with
`custodySearchScopeFor({ canSeeAllCustody: access.custody.seeAll, userId })`.
