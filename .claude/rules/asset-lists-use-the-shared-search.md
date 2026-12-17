---
description: Any list that searches assets must go through the shared asset search, never a hand-written `contains` block
paths:
  - "apps/webapp/app/modules/**/*.ts"
  - "apps/webapp/app/routes/**/*.{ts,tsx}"
---

# Asset Lists Use The Shared Asset Search

Every asset search box reads its input the same way: a comma means "any of
these" (`220,229`), and a term matches name, description, QR id, barcodes, tags,
category, location, custodian and custom fields. A hand-written `contains` block
searches fewer fields and ignores commas. It still returns rows, so no check
notices.

```ts
// ❌ Bad: one literal term, a handful of fields
where.OR = [{ title: { contains: search, mode: "insensitive" } }];

// ✅ Good: the shared search, then narrow to this list's own assets
const terms = splitAssetSearchTerms(search); // ~/modules/asset/search.server
const ids = terms.length // no term in typed input matches nothing
  ? await resolveAssetSearchIds({ organizationId, terms, custodySearchScope })
  : [];
where.id = { in: listAssetIds.filter((id) => ids.includes(id)) };
```

`getAssets` / `buildAssetListWhere` lists get this already. Build the scope with
`custodySearchScopeFor({ canSeeAllCustody: access.custody.seeAll, userId })`.
