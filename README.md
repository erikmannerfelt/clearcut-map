# Arvidsjaur Clear-cut Map

Annual maps of forest clear cuts around Arvidsjaur, Sweden, 2018–2025, made with
machine learning on satellite embeddings and compared with Skogsstyrelsen's
records of completed fellings. This is a pilot.

Live at <https://erikmannerfelt.github.io/clearcut-map/>.

The website is on the `gh-pages` branch, which is replaced (not appended to) each
time the site is updated.

## Data sources

- The AlphaEarth Foundations Satellite Embedding dataset is produced by Google
  and Google DeepMind (CC BY 4.0), accessed via Source Cooperative.
- Completed fellings (*Utförd avverkning*): Skogsstyrelsen.
- Before/after images: contains modified Copernicus Sentinel-2 data, accessed
  via Microsoft Planetary Computer.
- Municipality boundary: © EuroGeographics (GISCO LAU 2021).
- Background maps: © OpenStreetMap contributors; imagery © Esri, Maxar,
  Earthstar Geographics, and the GIS User Community.
