import "server-only";
import { randomBase62 } from "./crypto";
import { cached } from "./cache";
import { execute, getConnection, query, queryOne } from "./db";
import { centroid } from "./faces/cluster";
import { decodeEmbedding, encodeEmbedding } from "./faces/embedding";
import {
  CARD_COLUMNS,
  LINKED_EXPORT,
  type Neighbors,
  type PhotoCard,
} from "./gallery";
import {
  neighborIds,
  personAlbumOptions,
  type AlbumNode,
  type PersonAlbumOption,
  type PersonPhotoSort,
} from "./person-photo-rules";

/*
 * Persone e volti per le pagine del proprietario. I chiamanti fanno
 * requireOwner(). Le impronte (faces.embedding) non escono mai da qui:
 * le query per le pagine non le selezionano.
 */

export type Person = {
  id: number;
  public_id: string;
  name: string;
  cover_face_id: number | null;
};

export type PersonListItem = Person & {
  photo_count: number;
  suggested_count: number;
  cover_key: string | null;
};

/** Volto da mostrare: miniatura e foto di provenienza, niente impronta. */
export type FaceTile = {
  id: number;
  face_key: string | null;
  photo_public_id: string;
  photo_filename: string;
  taken_at: Date | null;
  suggest_score: number | null;
};

const FACE_TILE = `f.id, f.gcs_face_key AS face_key, p.public_id AS photo_public_id,
  p.original_filename AS photo_filename, p.taken_at, f.suggest_score`;

// ---------------------------------------------------------------------
// Letture
// ---------------------------------------------------------------------

export async function listPeople(): Promise<PersonListItem[]> {
  // Conta foto e suggerimenti di ogni persona: in cache finché cambiano i volti.
  const rows = await cached("volti:persone", ["volti"], listPeopleUncached);
  return [...rows];
}

async function listPeopleUncached(): Promise<PersonListItem[]> {
  return query<PersonListItem>(
    `SELECT pe.id, pe.public_id, pe.name, pe.cover_face_id,
            (SELECT COUNT(DISTINCT f.photo_id) FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
              WHERE f.person_id = pe.id AND f.status = 'confirmed') AS photo_count,
            (SELECT COUNT(*) FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
              WHERE f.person_id = pe.id AND f.status = 'suggested') AS suggested_count,
            cf.gcs_face_key AS cover_key
       FROM people pe
       LEFT JOIN faces cf ON cf.id = pe.cover_face_id
      ORDER BY pe.name`,
  );
}

/** Persone con almeno una foto confermata, per i filtri (solo proprietario). */
export async function peopleOptions(): Promise<
  { id: number; public_id: string; name: string }[]
> {
  const rows = await cached("volti:opzioni", ["volti"], () =>
    peopleOptionsUncached(),
  );
  return [...rows];
}

async function peopleOptionsUncached(): Promise<
  { id: number; public_id: string; name: string }[]
> {
  return query(
    `SELECT pe.id, pe.public_id, pe.name FROM people pe
      WHERE EXISTS (SELECT 1 FROM faces f WHERE f.person_id = pe.id AND f.status = 'confirmed')
      ORDER BY pe.name`,
  );
}

export async function getPerson(publicId: string): Promise<Person | null> {
  return queryOne<Person>(
    "SELECT id, public_id, name, cover_face_id FROM people WHERE public_id = ?",
    [publicId],
  );
}

/** Un gruppo di volti senza nome viene proposto solo da questo numero di volti in su: i più piccoli sono quasi sempre sconosciuti. */
export const MIN_CLUSTER_SIZE = 5;

export type FacesSummary = {
  scanned: number;
  pending: number;
  unknown: number;
  /** Gruppi proposti in "Da riconoscere" (almeno MIN_CLUSTER_SIZE volti). */
  groups: number;
  /** Gruppi più piccoli, non mostrati. */
  smallGroups: number;
  suggested: number;
  ignored: number;
};

export async function facesSummary(): Promise<FacesSummary> {
  return cached("volti:riepilogo", ["volti"], facesSummaryUncached);
}

async function facesSummaryUncached(): Promise<FacesSummary> {
  const [row, sizes] = await Promise.all([
    queryOne<Omit<FacesSummary, "groups" | "smallGroups">>(
      `SELECT
         (SELECT COUNT(*) FROM photos WHERE deleted_at IS NULL AND faces_scanned_at IS NOT NULL) AS scanned,
         (SELECT COUNT(*) FROM photos WHERE deleted_at IS NULL AND gcs_preview_key IS NOT NULL AND faces_scanned_at IS NULL) AS pending,
         (SELECT COUNT(*) FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
           WHERE f.status = 'unknown' AND f.cluster_id IS NOT NULL) AS unknown,
         (SELECT COUNT(*) FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL WHERE f.status = 'suggested') AS suggested,
         (SELECT COUNT(*) FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL WHERE f.status = 'ignored') AS ignored`,
    ),
    // Un solo passaggio sui gruppi: quanti arrivano alla soglia e quanti no.
    queryOne<{ big: unknown; small: unknown }>(
      `SELECT SUM(t.n >= ?) AS big, SUM(t.n < ?) AS small FROM (
         SELECT COUNT(*) AS n FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
          WHERE f.status = 'unknown' AND f.cluster_id IS NOT NULL GROUP BY f.cluster_id
       ) t`,
      [MIN_CLUSTER_SIZE, MIN_CLUSTER_SIZE],
    ),
  ]);
  // SUM restituisce un DECIMAL (stringa per mysql2), o NULL se non ci sono gruppi.
  return {
    ...row!,
    groups: Number(sizes?.big ?? 0),
    smallGroups: Number(sizes?.small ?? 0),
  };
}

export type Cluster = { cluster_id: number; size: number; faces: FaceTile[] };

/**
 * Gruppi di volti senza nome con almeno MIN_CLUSTER_SIZE volti, dal più grande, con i primi volti di ognuno.
 * Con `first` quel gruppo viene mostrato per primo, anche se è più piccolo (es. volti appena ripristinati).
 */
export async function listClusters(
  offset: number,
  limit: number,
  perCluster = 18,
  first = 0,
): Promise<Cluster[]> {
  const groups = await query<{ cluster_id: number; size: number }>(
    `SELECT f.cluster_id, COUNT(*) AS size FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
      WHERE f.status = 'unknown' AND f.cluster_id IS NOT NULL
      GROUP BY f.cluster_id HAVING size >= ? OR f.cluster_id = ?
      ORDER BY f.cluster_id = ? DESC, size DESC, f.cluster_id LIMIT ? OFFSET ?`,
    [MIN_CLUSTER_SIZE, first, first, limit, offset],
  );
  if (!groups.length) return [];
  const faces = await query<FaceTile & { cluster_id: number; rn: number }>(
    `SELECT * FROM (
       SELECT ${FACE_TILE}, f.cluster_id,
              ROW_NUMBER() OVER (PARTITION BY f.cluster_id ORDER BY f.det_score DESC, f.id) AS rn
         FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
        WHERE f.status = 'unknown' AND f.cluster_id IN (?)
     ) t WHERE rn <= ?`,
    [groups.map((g) => g.cluster_id), perCluster],
  );
  return groups.map((g) => ({
    ...g,
    faces: faces.filter((f) => f.cluster_id === g.cluster_id),
  }));
}

/** Volti messi da parte con "Non mi interessa", gli ultimi prima. */
export async function listIgnoredFaces(
  offset: number,
  limit: number,
): Promise<FaceTile[]> {
  return query<FaceTile>(
    `SELECT ${FACE_TILE}
       FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
      WHERE f.status = 'ignored'
      ORDER BY f.id DESC LIMIT ? OFFSET ?`,
    [limit, offset],
  );
}

/** Suggerimenti raggruppati per persona, i più sicuri prima. */
export async function listSuggestions(
  limitPerPerson = 60,
): Promise<{ person: Person; total: number; faces: FaceTile[] }[]> {
  const people = await query<Person & { total: number }>(
    `SELECT pe.id, pe.public_id, pe.name, pe.cover_face_id, COUNT(*) AS total
       FROM faces f JOIN people pe ON pe.id = f.person_id
       JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
      WHERE f.status = 'suggested'
      GROUP BY pe.id ORDER BY pe.name`,
  );
  if (!people.length) return [];
  const faces = await query<FaceTile & { person_id: number; rn: number }>(
    `SELECT * FROM (
       SELECT ${FACE_TILE}, f.person_id,
              ROW_NUMBER() OVER (PARTITION BY f.person_id ORDER BY f.suggest_score DESC, f.id) AS rn
         FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
        WHERE f.status = 'suggested'
     ) t WHERE rn <= ?`,
    [limitPerPerson],
  );
  return people.map(({ total, ...person }) => ({
    person,
    total,
    faces: faces.filter((f) => f.person_id === person.id),
  }));
}

// Foto della persona: quelle con un suo volto confermato, fuori dal cestino.
// Un export collegato a un CR2 della stessa persona è la stessa foto: si mostra solo il CR2.
const PERSON_PHOTOS_WHERE = `
      p.deleted_at IS NULL
        AND p.id IN (SELECT f.photo_id FROM faces f WHERE f.person_id = ? AND f.status = 'confirmed')
        AND NOT (p.derived_from_id IS NOT NULL AND p.match_status IN ('auto', 'confirmed')
                 AND p.derived_from_id IN (SELECT f.photo_id FROM faces f WHERE f.person_id = ? AND f.status = 'confirmed'))`;

/**
 * Id di tutte le foto della persona, già nell'ordine scelto (le foto senza
 * data in fondo). Una sola query leggera (solo id): filtro per album,
 * conteggio e pagina si fanno poi su questo elenco.
 */
export async function personPhotoIds(
  personId: number,
  sort: PersonPhotoSort,
): Promise<number[]> {
  const dir = sort === "vecchie" ? "ASC" : "DESC";
  const rows = await query<{ id: number }>(
    `SELECT p.id FROM photos p
      WHERE ${PERSON_PHOTOS_WHERE}
      ORDER BY p.taken_at IS NULL, p.taken_at ${dir}, p.taken_at_subsec ${dir}, p.id ${dir}`,
    [personId, personId],
  );
  return rows.map((r) => r.id);
}

/**
 * Album in cui stanno le foto indicate, direttamente o con il loro export
 * collegato (dopo l'unione degli album, nell'album c'è il JPEG lavorato e il
 * CR2 no). photo_id è sempre la foto indicata.
 */
export async function albumLinksOfPhotos(
  photoIds: number[],
): Promise<{ album_id: number; photo_id: number }[]> {
  if (photoIds.length === 0) return [];
  return query<{ album_id: number; photo_id: number }>(
    `SELECT ap.album_id, ap.photo_id FROM album_photos ap WHERE ap.photo_id IN (?)
     UNION
     SELECT ap.album_id, e.derived_from_id AS photo_id
       FROM photos e FORCE INDEX (ix_photos_derived)
       JOIN album_photos ap ON ap.photo_id = e.id
      WHERE e.derived_from_id IN (?) AND e.match_status IN ('auto', 'confirmed') AND e.deleted_at IS NULL`,
    [photoIds, photoIds],
  );
}

/** Album fuori dal cestino, solo i campi per l'albero del filtro. */
export async function albumNodes(): Promise<AlbumNode[]> {
  return query<AlbumNode>(
    "SELECT id, public_id, title, parent_id, date_from FROM albums WHERE deleted_at IS NULL",
  );
}

/**
 * Foto della persona come le mostra la sua pagina: tutte in ordine, gli album
 * del filtro e, se `albumPublicId` è uno di questi, solo le foto dell'album
 * (con i sotto-album). La stessa funzione serve la pagina della persona e le
 * frecce della foto aperta da lì, così l'ordine è sempre lo stesso.
 */
export async function personPhotoList(
  personId: number,
  sort: PersonPhotoSort,
  albumPublicId?: string,
): Promise<{
  allIds: number[];
  ids: number[];
  albumOptions: PersonAlbumOption[];
  album?: PersonAlbumOption;
}> {
  const [allIds, albums] = await Promise.all([
    personPhotoIds(personId, sort),
    albumNodes(),
  ]);
  const albumOptions = personAlbumOptions(
    await albumLinksOfPhotos(allIds),
    albums,
  );
  const album = albumPublicId
    ? albumOptions.find((a) => a.public_id === albumPublicId)
    : undefined;
  const ids = album ? allIds.filter((id) => album.photoIds.has(id)) : allIds;
  return { allIds, ids, albumOptions, album };
}

/**
 * Foto precedente e successiva tra quelle della persona (stesso ordine e
 * filtro album della sua pagina), con le anteprime da precaricare. null se
 * la foto non è (più) tra quelle della persona.
 */
export async function personNeighbors(
  personId: number,
  photoId: number,
  sort: PersonPhotoSort,
  albumPublicId?: string,
): Promise<(Neighbors & { album?: PersonAlbumOption }) | null> {
  // Senza filtro album basta l'elenco degli id (una query leggera).
  const list = albumPublicId
    ? await personPhotoList(personId, sort, albumPublicId)
    : { ids: await personPhotoIds(personId, sort), album: undefined };
  const n = neighborIds(list.ids, photoId);
  if (!n) return null;
  const cards = await photoCardsByIds(
    [n.prev, n.next].filter((id): id is number => id !== null),
  );
  const card = (id: number | null) =>
    id === null ? undefined : cards.find((c) => c.id === id);
  return {
    prev: card(n.prev)?.public_id ?? null,
    next: card(n.next)?.public_id ?? null,
    prevPreview: card(n.prev)?.preview_key ?? null,
    nextPreview: card(n.next)?.preview_key ?? null,
    index: n.index,
    total: n.total,
    album: list.album,
  };
}

/** Schede delle foto indicate, nello stesso ordine degli id. */
export async function photoCardsByIds(ids: number[]): Promise<PhotoCard[]> {
  if (ids.length === 0) return [];
  const rows = await query<PhotoCard>(
    `SELECT ${CARD_COLUMNS}
       FROM photos p
       ${LINKED_EXPORT}
      WHERE p.id IN (?)`,
    [ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is PhotoCard => !!r);
}

/** Volti confermati della persona (per togliere quelli sbagliati). */
export async function personFaces(
  personId: number,
  limit = 120,
): Promise<FaceTile[]> {
  return query<FaceTile>(
    `SELECT ${FACE_TILE} FROM faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
      WHERE f.person_id = ? AND f.status = 'confirmed'
      ORDER BY f.confirmed_at DESC, f.id DESC LIMIT ?`,
    [personId, limit],
  );
}

/** Nomi delle persone confermate in una foto (pagina della foto). */
export async function peopleInPhoto(
  photoId: number,
): Promise<{ public_id: string; name: string }[]> {
  return query<{ public_id: string; name: string }>(
    `SELECT DISTINCT pe.public_id, pe.name FROM faces f JOIN people pe ON pe.id = f.person_id
      WHERE f.photo_id = ? AND f.status = 'confirmed' ORDER BY pe.name`,
    [photoId],
  );
}

// ---------------------------------------------------------------------
// Modifiche
// ---------------------------------------------------------------------

export const PERSON_NAME_MAX = 120;

/** Persona con questo nome (maiuscole e accenti non contano), creata se manca. */
export async function findOrCreatePerson(name: string): Promise<Person> {
  const existing = await queryOne<Person>(
    "SELECT id, public_id, name, cover_face_id FROM people WHERE name = ?",
    [name],
  );
  if (existing) return existing;
  const publicId = randomBase62(22);
  const res = await execute(
    "INSERT INTO people (public_id, name) VALUES (?, ?)",
    [publicId, name],
  );
  return { id: res.insertId, public_id: publicId, name, cover_face_id: null };
}

/**
 * Ricalcola il volto tipo dalle conferme e, se manca o non è più suo,
 * sceglie come foto profilo il volto confermato più nitido.
 */
export async function refreshPerson(personId: number): Promise<void> {
  const rows = await query<{ embedding: Buffer }>(
    "SELECT embedding FROM faces WHERE person_id = ? AND status = 'confirmed'",
    [personId],
  );
  const c = centroid(rows.map((r) => decodeEmbedding(r.embedding)));
  await execute(
    `UPDATE people pe SET centroid = ?,
            cover_face_id = IF(
              pe.cover_face_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM faces f WHERE f.id = pe.cover_face_id AND f.person_id = pe.id AND f.status = 'confirmed'),
              pe.cover_face_id,
              (SELECT f.id FROM faces f WHERE f.person_id = pe.id AND f.status = 'confirmed'
                ORDER BY f.det_score DESC, f.id LIMIT 1))
      WHERE pe.id = ?`,
    [c ? encodeEmbedding(c) : null, personId],
  );
}

/**
 * Dà il nome a un gruppo, tranne i volti esclusi: restano senza nome e
 * vengono segnati come "non è lei/lui", così il raggruppamento notturno
 * non li ripropone come suggerimenti per la stessa persona.
 */
export async function nameCluster(
  clusterId: number,
  personId: number,
  excludedFaceIds: number[],
): Promise<number> {
  const conn = await getConnection();
  try {
    await conn.beginTransaction();
    if (excludedFaceIds.length) {
      await conn.query(
        `INSERT IGNORE INTO face_rejections (face_id, person_id)
         SELECT id, ? FROM faces WHERE cluster_id = ? AND status = 'unknown' AND id IN (?)`,
        [personId, clusterId, excludedFaceIds],
      );
      await conn.query(
        "UPDATE faces SET cluster_id = NULL WHERE cluster_id = ? AND status = 'unknown' AND id IN (?)",
        [clusterId, excludedFaceIds],
      );
    }
    const [res] = await conn.query<import("mysql2").ResultSetHeader>(
      `UPDATE faces SET status = 'confirmed', person_id = ?, cluster_id = NULL, suggest_score = NULL,
              confirmed_at = UTC_TIMESTAMP()
        WHERE cluster_id = ? AND status = 'unknown'`,
      [personId, clusterId],
    );
    await conn.commit();
    return res.affectedRows;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

/** "Non mi interessa": i volti del gruppo non vengono più proposti. */
export async function ignoreCluster(clusterId: number): Promise<void> {
  await execute(
    "UPDATE faces SET status = 'ignored', cluster_id = NULL WHERE cluster_id = ? AND status = 'unknown'",
    [clusterId],
  );
}

/**
 * Annulla "Non mi interessa": i volti tornano senza nome, tutti in un gruppo
 * nuovo così si vedono subito in "Da riconoscere". Il prossimo
 * raggruppamento (npm run volti) li rimette con i volti simili.
 */
export async function restoreIgnoredFaces(
  faceIds: number[],
): Promise<{ restored: number; clusterId: number }> {
  if (!faceIds.length) return { restored: 0, clusterId: 0 };
  const row = await queryOne<{ next: number }>(
    "SELECT COALESCE(MAX(cluster_id), 0) + 1 AS next FROM faces",
  );
  const clusterId = row!.next;
  const res = await execute(
    "UPDATE faces SET status = 'unknown', cluster_id = ? WHERE status = 'ignored' AND id IN (?)",
    [clusterId, faceIds],
  );
  return { restored: res.affectedRows, clusterId };
}

export async function confirmSuggestions(
  personId: number,
  faceIds: number[],
): Promise<void> {
  if (!faceIds.length) return;
  await execute(
    `UPDATE faces SET status = 'confirmed', suggest_score = NULL, confirmed_at = UTC_TIMESTAMP()
      WHERE person_id = ? AND status = 'suggested' AND id IN (?)`,
    [personId, faceIds],
  );
}

/**
 * Conferma in blocco tutti i suggerimenti della persona (anche quelli non
 * mostrati), tranne i volti esclusi. Un solo UPDATE sull'indice
 * (person_id, status); le foto nel cestino restano fuori, come nel conteggio.
 */
export async function confirmAllSuggestions(
  personId: number,
  excludedFaceIds: number[],
): Promise<number> {
  const res = await execute(
    `UPDATE faces f JOIN photos p ON p.id = f.photo_id AND p.deleted_at IS NULL
        SET f.status = 'confirmed', f.suggest_score = NULL, f.confirmed_at = UTC_TIMESTAMP()
      WHERE f.person_id = ? AND f.status = 'suggested'${excludedFaceIds.length ? " AND f.id NOT IN (?)" : ""}`,
    excludedFaceIds.length ? [personId, excludedFaceIds] : [personId],
  );
  return res.affectedRows;
}

/** "Non è lei/lui": il volto torna senza nome e non verrà più proposto per questa persona. */
export async function rejectFaces(
  personId: number,
  faceIds: number[],
  from: "suggested" | "confirmed",
): Promise<void> {
  if (!faceIds.length) return;
  const ids = (
    await query<{ id: number }>(
      "SELECT id FROM faces WHERE person_id = ? AND status = ? AND id IN (?)",
      [personId, from, faceIds],
    )
  ).map((r) => r.id);
  if (!ids.length) return;
  await execute(
    "INSERT IGNORE INTO face_rejections (face_id, person_id) VALUES ?",
    [ids.map((id) => [id, personId])],
  );
  await execute(
    `UPDATE faces SET status = 'unknown', person_id = NULL, suggest_score = NULL, confirmed_at = NULL, cluster_id = NULL
      WHERE id IN (?)`,
    [ids],
  );
}

export async function renamePerson(
  personId: number,
  name: string,
): Promise<{ error: string } | { ok: true }> {
  const clash = await queryOne<{ id: number }>(
    "SELECT id FROM people WHERE name = ? AND id <> ?",
    [name, personId],
  );
  if (clash)
    return {
      error:
        'Esiste già una persona con questo nome: usa "Unisci" se sono la stessa.',
    };
  await execute("UPDATE people SET name = ? WHERE id = ?", [name, personId]);
  return { ok: true };
}

/** Sposta volti e scarti di `fromId` su `intoId` ed elimina `fromId`. */
export async function mergePeople(
  fromId: number,
  intoId: number,
): Promise<void> {
  if (fromId === intoId) return;
  const conn = await getConnection();
  try {
    await conn.beginTransaction();
    await conn.query("UPDATE people SET cover_face_id = NULL WHERE id = ?", [
      fromId,
    ]);
    await conn.query("UPDATE faces SET person_id = ? WHERE person_id = ?", [
      intoId,
      fromId,
    ]);
    await conn.query(
      "INSERT IGNORE INTO face_rejections (face_id, person_id, created_at) SELECT face_id, ?, created_at FROM face_rejections WHERE person_id = ?",
      [intoId, fromId],
    );
    await conn.query("DELETE FROM people WHERE id = ?", [fromId]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  await refreshPerson(intoId);
}

/**
 * Elimina la persona e i suoi volti (impronte comprese): sono dati
 * biometrici e non devono restare. Le foto restano; i volti non vengono
 * ritrovati finché non si rianalizza la foto con `--rifai`.
 */
export async function deletePerson(personId: number): Promise<void> {
  const conn = await getConnection();
  try {
    await conn.beginTransaction();
    await conn.query("UPDATE people SET cover_face_id = NULL WHERE id = ?", [
      personId,
    ]);
    await conn.query("DELETE FROM faces WHERE person_id = ?", [personId]);
    await conn.query("DELETE FROM people WHERE id = ?", [personId]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}
