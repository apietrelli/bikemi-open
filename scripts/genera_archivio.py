"""Genera archivio.json (confronto annuale) dai Parquet mensili delle release data-YYYY-MM.

Elabora un mese alla volta per contenere la memoria. Uso:
    python scripts/genera_archivio.py --out archivio.json [--cache cartella]
"""
import argparse
import calendar
import datetime as dt
import json
import math
import os
import statistics
import tempfile
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

import duckdb

REPO = os.environ.get("GITHUB_REPOSITORY", "apietrelli/bikemi-open")
PRIMO_MESE = (2025, 1)
STAZIONI_ESCLUSE = ("1942",)
SOGLIA_FURGONE = 5  # variazioni >= 5 bici in 15 minuti: probabile spostamento del gestore
MIN_ISTANTI_GIORNO = 72
FESTE_FISSE = {(1, 1): "Capodanno", (1, 6): "Epifania", (4, 25): "25 aprile", (5, 1): "1° maggio",
               (6, 2): "2 giugno", (8, 15): "Ferragosto", (11, 1): "Ognissanti", (12, 7): "Sant'Ambrogio",
               (12, 8): "Immacolata", (12, 25): "Natale", (12, 26): "Santo Stefano"}


def mesi_chiusi(oggi):
    anno, mese = PRIMO_MESE
    while (anno, mese) < (oggi.year, oggi.month):
        yield anno, mese
        anno, mese = (anno + 1, 1) if mese == 12 else (anno, mese + 1)


def scarica_mese(anno, mese, cartella):
    """Ritorna il percorso locale del Parquet, oppure None se la release non esiste."""
    nome = f"bikemi_{anno}-{mese:02d}.parquet"
    percorso = os.path.join(cartella, nome)
    if os.path.exists(percorso):
        return percorso
    url = f"https://github.com/{REPO}/releases/download/data-{anno}-{mese:02d}/{nome}"
    try:
        urllib.request.urlretrieve(url, percorso + ".tmp")
    except urllib.error.HTTPError as errore:
        if errore.code == 404:
            return None
        raise
    os.replace(percorso + ".tmp", percorso)
    return percorso


def prepara_intervalli(con, percorso):
    """Una riga per stazione e quarto d'ora (il piu' vicino), con la variazione dal precedente."""
    escluse = ",".join(f"'{s}'" for s in STAZIONI_ESCLUSE)
    con.execute(f"""
        CREATE OR REPLACE TEMP TABLE i AS
        WITH s AS (
          SELECT station_id::VARCHAR id, round(epoch(timestamp) / 900)::BIGINT slot,
            arg_max(bikes_available, timestamp)::INT bici,
            arg_max(coalesce(is_installed, true) AND coalesce(is_renting, true)
                    AND coalesce(is_returning, true), timestamp) attiva,
            arg_max(name::VARCHAR, timestamp) nome,
            arg_max(lat::DOUBLE, timestamp) lat, arg_max(lon::DOUBLE, timestamp) lon
          FROM read_parquet('{percorso}') WHERE station_id::VARCHAR NOT IN ({escluse}) GROUP BY 1, 2),
        d AS (
          SELECT *, bici - lag(bici) OVER w d,
            slot - lag(slot) OVER w = 1 AND attiva AND lag(attiva) OVER w valido
          FROM s WINDOW w AS (PARTITION BY id ORDER BY slot))
        SELECT *, timezone('Europe/Rome', to_timestamp(slot * 900)) t FROM d""")


def giorni_del_mese(con):
    return con.execute(f"""
        SELECT t::DATE, count(DISTINCT slot),
          coalesce(sum(-d) FILTER (WHERE valido AND d < 0 AND abs(d) < {SOGLIA_FURGONE}), 0)
        FROM i GROUP BY 1""").fetchall()


def stazioni_del_mese(con):
    return con.execute(f"""
        SELECT id, year(t), month(t),
          count(*) FILTER (WHERE valido),
          coalesce(sum(-d) FILTER (WHERE valido AND d < 0 AND abs(d) < {SOGLIA_FURGONE}), 0),
          count(*) FILTER (WHERE attiva),
          count(*) FILTER (WHERE attiva AND bici = 0),
          arg_max(nome, slot), median(lat), median(lon)
        FROM i GROUP BY 1, 2, 3""").fetchall()


def pasqua(anno):
    a, b, c = anno % 19, anno // 100, anno % 100
    d, e = divmod(b, 4)
    g = (8 * b + 13) // 25
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 19 * l) // 433
    mese = (h + l - 7 * m + 90) // 25
    return dt.date(anno, mese, (h + l - 7 * m + 33 * mese + 19) % 32)


def festa(giorno):
    domenica = pasqua(giorno.year)
    if giorno == domenica:
        return "Pasqua"
    if giorno == domenica + dt.timedelta(days=1):
        return "Pasquetta"
    if (giorno.month, giorno.day) == (10, 4) and giorno.year >= 2026:
        return "4 ottobre"
    return FESTE_FISSE.get((giorno.month, giorno.day))


def righe_giorni(somme, ultimo_giorno):
    """Normalizza i prelievi a 96 rilevazioni e scarta i giorni troppo incompleti."""
    righe = []
    for giorno, (istanti, prelievi) in sorted(somme.items()):
        if giorno > ultimo_giorno or istanti < MIN_ISTANTI_GIORNO:
            continue
        nome = festa(giorno)
        tipo = "festivo" if nome else "weekend" if giorno.weekday() >= 5 else "feriale"
        righe.append([giorno.isoformat(), round(prelievi * 96 / istanti), tipo, nome])
    return righe


def righe_stazioni(righe):
    """Per stazione e anno: vettori mensili e posizione mediana."""
    stazioni = {}
    for id_, anno, mese, intervalli, prelievi, attivi, vuota, nome, lat, lon in sorted(righe, key=lambda r: r[:3]):
        stazione = stazioni.setdefault(id_, {"nome": nome, "anni": {}})
        stazione["nome"] = nome
        dati = stazione["anni"].setdefault(anno, {k: [0] * 12 for k in ("p", "n", "att", "v")} | {"pos": []})
        for chiave, valore in (("p", prelievi), ("n", intervalli), ("att", attivi), ("v", vuota)):
            dati[chiave][mese - 1] += valore
        dati["pos"].append((lat, lon))
    for stazione in stazioni.values():
        for dati in stazione["anni"].values():
            lat, lon = (statistics.median(asse) for asse in zip(*dati.pop("pos")))
            dati["lat"], dati["lon"] = round(lat, 5), round(lon, 5)
    return list(stazioni.values())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="archivio.json")
    parser.add_argument("--cache", help="cartella dei Parquet (default: temporanea)")
    argomenti = parser.parse_args()
    print("=== Archivio annuale BikeMi ===")
    oggi = dt.datetime.now(ZoneInfo("Europe/Rome")).date()
    cartella = argomenti.cache or tempfile.mkdtemp()
    con = duckdb.connect()
    somme, stazioni, mancanti, fine = {}, [], [], None
    for anno, mese in mesi_chiusi(oggi):
        percorso = scarica_mese(anno, mese, cartella)
        if percorso is None:
            mancanti.append(f"{anno}-{mese:02d}")
            continue
        if mancanti:
            raise SystemExit(f"ERRORE: mesi mancanti prima di {anno}-{mese:02d}: {', '.join(mancanti)}")
        prepara_intervalli(con, percorso)
        for giorno, istanti, prelievi in giorni_del_mese(con):
            totale = somme.setdefault(giorno, [0, 0])
            totale[0] += istanti
            totale[1] += prelievi
        stazioni += stazioni_del_mese(con)
        fine = dt.date(anno, mese, calendar.monthrange(anno, mese)[1])
        print(f"OK   {anno}-{mese:02d}")
    if fine is None:
        raise SystemExit("ERRORE: nessun mese disponibile")
    for mancante in mancanti:
        print(f"WARN {mancante}: release non ancora pubblicata")
    giorni = righe_giorni(somme, fine)
    # il primo file UTC dell'anno successivo non deve creare mesi locali non ancora chiusi
    stazioni = [r for r in stazioni if (r[1], r[2]) <= (fine.year, fine.month)]
    uscita = {"generato": oggi.isoformat(), "fino_a": fine.isoformat(),
              "giorni": giorni, "stazioni": righe_stazioni(stazioni)}
    testo = json.dumps(uscita, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    with open(argomenti.out, "w", encoding="utf-8") as file:
        file.write(testo)
    print(f"OK   {argomenti.out}: {len(giorni)} giorni, {len(uscita['stazioni'])} stazioni, {len(testo) // 1024} KB")


if __name__ == "__main__":
    main()
