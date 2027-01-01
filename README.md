# BikeMi Open Data
 
Historical occupancy of BikeMi bike-sharing stations in Milan, collected every 15 minutes since January 2025.
 
> Independent personal project, not affiliated with or endorsed by BikeMi, its operator or the City of Milan.
 
## Download
 
Data files are attached to the [Releases](../../releases).
 
| Release | File | Content |
|---|---|---|
| `data-YYYY-MM` | `bikemi_YYYY-MM.parquet` | Raw 15-minute snapshots, one file per month |
| `data-latest` | `bikemi_hourly.parquet` | Hourly aggregate per station, full history |
| `data-latest` | `bikemi_stations.csv` | Station list |
| `archivio` | `archivio.json` | Daily and station-month pickups (Europe/Rome) for year-on-year comparison |
 
A web dashboard is planned.
 
## Quick start
 
```python
# pip install duckdb
import duckdb
 
url = "https://github.com/apietrelli/bikemi-open/releases/download/data-latest/bikemi_hourly.parquet"
 
duckdb.sql(f"""
    SELECT hour, round(avg(avg_bikes), 1) AS bikes
    FROM '{url}'
    GROUP BY hour
    ORDER BY hour
""").show()
```
 
All dates and hours are in **UTC**. Convert to `Europe/Rome` for local time.
 
## Schema: monthly files
 
| Column | Description |
|---|---|
| `timestamp` | Snapshot time (UTC) |
| `station_id`, `name` | Station identifier and name |
| `lat`, `lon` | Coordinates |
| `capacity` | Total docks |
| `bikes_available`, `docks_available` | Available bikes and free docks |
| `bike`, `ebike`, `ebike_childseat` | Available bikes by type |
| `is_renting`, `is_returning`, `is_installed` | Station status flags |
| `last_reported` | Last station update (UTC) |
| `num_vehicles_available` | Available vehicles as reported by the feed |
| `address`, `cross_street` | Location details |
 
Some of the last five fields may be empty for older months.
 
## Schema: hourly aggregate
 
| Column | Description |
|---|---|
| `station_id` | Station identifier |
| `date`, `hour`, `weekday` | Time slot (UTC) |
| `n_snapshots` | Snapshots in the hour |
| `avg_bikes`, `min_bikes`, `max_bikes` | Available bikes |
| `avg_docks` | Average free docks |
| `avg_bike`, `avg_ebike`, `avg_ebike_child` | Average by bike type |
| `avg_occupancy_pct` | Average occupancy (%) |
| `moves` | Sum of absolute changes between snapshots (lower-bound estimate of activity) |
 
## Source and license
 
Contains data under the [Norwegian Licence for Open Government Data (NLOD) 2.0](https://data.norge.no/nlod/en/2.0) distributed by [BikeMi](https://bikemi.com/en/open-data/realtime).
 
The data has been modified: snapshots were converted to Parquet and aggregated by hour. These derived datasets are released under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); please keep the BikeMi attribution above.
 
