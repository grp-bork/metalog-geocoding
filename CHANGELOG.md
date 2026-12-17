# Changelog

Changes that alter a verdict are listed under **Grading**: results produced by different
versions are not comparable there.

## Unreleased

### Grading

- `Bouvet Island` is a territory of Norway, as Svalbard is: Natural Earth folds it into
  the Norway unit, so a sample claiming it was `unknown_place`. It is now checked
  against the island's own admin-1 polygon.
- The distance to the claimed country now reaches across the 180th meridian. A
  point near it was measured to the nearest coast on its own side only (Scott
  Island to Antarctica: 1,722 km instead of ~600 km). This can turn a
  `claim_too_far` near the antimeridian into `ok`.

### Other

- New endpoint `POST /place-distance`: the distance from each of several coordinates
  to every place a free-text name may refer to, for checking candidate repairs of a
  broken coordinate. Names resolve against the boundary layers first, then
  Wikidata (which place) with OpenStreetMap outlines, then OpenStreetMap's
  Nominatim, all cached and rate-limited server-side.
- `/place-distance` reads more name shapes: trailing descriptors (`Amundsen Sea
  Polynya`), upwellings as their current, region adjectives (`North American`),
  more leading qualifiers (`Maritime Antarctica`), `Mts.`, and names joining several
  places (`Southern Ocean and Atlantic Ocean`), resolved part by part.
- `/place-distance` keeps the qualifiers of a name: `Hart, Michigan, United States`
  is no longer Hart in County Durham, and `United States: Michigan, Hart` (the
  `location` field's format) resolves. A candidate a qualifier rules out is dropped,
  the most specific remaining place wins (`Uppsala, Sweden` is the city, not the
  county), and each candidate lists the qualifiers it matched and those left
  unchecked. The `country` hint now also narrows Wikidata items, and Wikidata and
  OSM candidates carry a `country_code`.
- The default online lookup budget of one `/place-distance` call is 60 requests (was 20).
- The browser form has one tab per endpoint, each with that endpoint's request fields and its
  response under the JSON field names, plus the raw request and response. Test repairs is
  now **Add repairs** on the `/place-distance` tab.

## 0.2.0 (2026-10-28)

### Grading

- Territories that Natural Earth folds into a larger unit (Svalbard, French Guiana,
  Guadeloupe, Martinique, Mayotte, Réunion, Tokelau, Christmas Island, Cocos Islands)
  are checked against their own polygon, not the whole unit. A Svalbard sample near
  Oslo is now `different_location`, and Christmas and Cocos Islands are told apart.
- New error code `unknown_place`: a land name that is not a country or territory
  Natural Earth maps. It used to be `different_location` on a direct hit and `ok` on a
  shoreline fallback; it is now an error either way.
- New aliases: `Faroe Islands` (Natural Earth: `Faeroe Islands`), and `Korea` for
  South Korea.

### Other

- `not_on_land` reasons name the distance to the claimed place, as `different_location`
  reasons already did.
- `geocode` with type `best` skips the sea lookup after a direct land hit, and the
  nearest-sea lookup is about 10× faster. Results are unchanged.
- `ERROR_CODES` now has seven entries.

## 0.1.0 (2026-10-28)

First public release. Archived on Zenodo:
[10.5281/zenodo.23734817](https://doi.org/10.5281/zenodo.23734817).
