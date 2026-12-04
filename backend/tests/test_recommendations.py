from __future__ import annotations

from unittest.mock import AsyncMock

from fastapi.testclient import TestClient

from app.schemas.music import TrackRead
from services.music.aggregator import aggregator
from services.music.dto import SearchResultDTO, Service, TrackDTO
from services.recommendations.candidates import CandidateSource, CandidateTrack
from services.recommendations.profile import UserTasteProfile
from services.recommendations.ranker import rank_and_mix


def _auth_headers(client: TestClient, email: str = "wave_user@example.com") -> dict[str, str]:
    reg = client.post(
        "/api/auth/register",
        json={"email": email, "password": "StrongPassword123!", "full_name": "Wave User"},
    )
    assert reg.status_code in (200, 201), reg.text
    tok = client.post(
        "/api/auth/token",
        data={"username": email, "password": "StrongPassword123!"},
    )
    assert tok.status_code == 200, tok.text
    return {"Authorization": f"Bearer {tok.json()['access_token']}"}


def _make_track_read(
    service: str,
    service_id: str,
    title: str,
    artist: str,
    *,
    liked: bool = False,
) -> TrackRead:
    return TrackRead(
        id=abs(hash(f"{service}:{service_id}")) % 100000 + 1,
        track_key=f"{service}:{service_id}",
        service=service,
        service_id=service_id,
        title=title,
        artist=artist,
        artists=[artist],
        source="YT",
        sources=["YT"],
        duration=200,
        duration_ms=200000,
        liked=liked,
    )


def _make_dto(service: Service, sid: str, title: str, artist: str) -> TrackDTO:
    return TrackDTO(
        service=service,
        service_id=sid,
        title=title,
        artists=(artist,),
        duration_ms=195000,
        is_playable=True,
    )


def test_recommendations_require_auth(client: TestClient):
    assert client.get("/api/recommendations/wave").status_code == 401
    assert client.get("/api/recommendations/next").status_code == 401
    assert client.get("/api/recommendations/similar/youtube/abc").status_code == 401
    assert (
        client.post(
            "/api/recommendations/feedback",
            json={"service": "youtube", "service_id": "abc", "action": "skip"},
        ).status_code
        == 401
    )


def test_rank_and_mix_filters_dedups_and_diversifies():
    profile = UserTasteProfile(
        user_id=1,
        artist_weights={"daft punk": 5.0, "justice": 3.0},
        disliked_keys={("youtube", "bad_1")},
        recent_keys={("youtube", "recent_1")},
        known_keys={("youtube", "anchor_1")},
        liked_keys={("youtube", "anchor_1")},
        fallback_pool=[
            _make_track_read("youtube", "anchor_1", "A New Error", "Moderat", liked=True),
        ],
    )

    candidates = [
        # Disliked and recent must be filtered
        CandidateTrack(_make_track_read("youtube", "bad_1", "Bad Track", "Daft Punk"), CandidateSource.SIMILAR_TRACK),
        CandidateTrack(_make_track_read("youtube", "recent_1", "Recent Track", "Daft Punk"), CandidateSource.SIMILAR_TRACK),
        # Cross-service duplicate of ("youtube", "j_1")
        CandidateTrack(_make_track_read("youtube", "j_1", "D.A.N.C.E.", "Justice"), CandidateSource.SIMILAR_TRACK),
        CandidateTrack(_make_track_read("vk", "vk_j_1", "D.A.N.C.E.", "Justice"), CandidateSource.ARTIST_SEARCH),
        # 3 tracks by Daft Punk should be capped at 2 across the whole wave
        CandidateTrack(_make_track_read("youtube", "dp_1", "Around the World", "Daft Punk"), CandidateSource.SIMILAR_TRACK),
        CandidateTrack(_make_track_read("youtube", "dp_2", "Harder Better", "Daft Punk"), CandidateSource.SIMILAR_TRACK),
        CandidateTrack(_make_track_read("youtube", "dp_3", "Robot Rock", "Daft Punk"), CandidateSource.SIMILAR_TRACK),
        # Other artist
        CandidateTrack(_make_track_read("youtube", "k_1", "Nightcall", "Kavinsky"), CandidateSource.PERSONAL_FEED),
    ]

    result = rank_and_mix(
        candidates,
        profile,
        seed="02.12.2026",
        limit=10,
        exclude_keys={("youtube", "excluded_1")},
        include_anchors=True,
    )

    ids = {(t.service, t.service_id) for t in result}
    assert ("youtube", "bad_1") not in ids
    assert ("youtube", "recent_1") not in ids
    # Only one copy of D.A.N.C.E.
    dance_count = sum(1 for t in result if t.title == "D.A.N.C.E.")
    assert dance_count == 1
    # Daft Punk capped at 2 across discovery + anchor
    dp_count = sum(1 for t in result if t.artist == "Daft Punk")
    assert dp_count <= 2
    # Anchor should be included in the mix
    assert ("youtube", "anchor_1") in ids


def test_feedback_endpoint_updates_counters(client: TestClient):
    headers = _auth_headers(client, "fb_user@example.com")

    for action in ("play_start", "play_complete", "skip", "dislike"):
        res = client.post(
            "/api/recommendations/feedback",
            json={
                "service": "youtube",
                "service_id": "vid_123",
                "action": action,
                "listened_ms": 45000,
                "duration_ms": 180000,
                "title": "Test Song",
                "artist": "Test Artist",
            },
            headers=headers,
        )
        assert res.status_code == 200, res.text

    data = res.json()
    assert data["play_count"] == 1
    assert data["complete_count"] == 1
    assert data["skip_count"] == 1
    assert data["disliked"] is True

    undis = client.post(
        "/api/recommendations/feedback",
        json={"service": "youtube", "service_id": "vid_123", "action": "undislike"},
        headers=headers,
    )
    assert undis.status_code == 200
    assert undis.json()["disliked"] is False


def test_wave_caching_dislike_invalidation_and_next(client: TestClient, monkeypatch):
    headers = _auth_headers(client, "cache_user@example.com")

    # Seed user with a liked track
    like_res = client.put(
        "/api/music/tracks/youtube/seed_vid/like",
        json={"title": "Seed Track", "artist": "Seed Artist", "duration": 200},
        headers=headers,
    )
    assert like_res.status_code in (200, 201), like_res.text

    mock_similar = AsyncMock(
        return_value=[
            _make_dto(Service.YOUTUBE, "rec_1", "Rec One", "Artist A"),
            _make_dto(Service.YOUTUBE, "rec_2", "Rec Two", "Artist B"),
            _make_dto(Service.YOUTUBE, "rec_3", "Rec Three", "Artist C"),
        ]
    )
    mock_search = AsyncMock(
        return_value=SearchResultDTO(
            query="Seed Artist",
            tracks=(_make_dto(Service.YOUTUBE, "rec_4", "Rec Four", "Artist D"),),
        )
    )
    monkeypatch.setattr(aggregator, "get_similar_tracks", mock_similar)
    monkeypatch.setattr(aggregator, "search", mock_search)

    # First call generates and caches
    w1 = client.get("/api/recommendations/wave", headers=headers)
    assert w1.status_code == 200, w1.text
    d1 = w1.json()
    assert d1["cached"] is False
    assert len(d1["tracks"]) >= 3

    # Second call hits daily cache
    w2 = client.get("/api/recommendations/wave", headers=headers)
    assert w2.status_code == 200
    assert w2.json()["cached"] is True

    # Dislike rec_1 -> invalidates cache and removes rec_1
    fb = client.post(
        "/api/recommendations/feedback",
        json={"service": "youtube", "service_id": "rec_1", "action": "dislike", "title": "Rec One", "artist": "Artist A"},
        headers=headers,
    )
    assert fb.status_code == 200

    w3 = client.get("/api/recommendations/wave", headers=headers)
    assert w3.status_code == 200
    d3 = w3.json()
    assert d3["cached"] is False
    assert all(t["service_id"] != "rec_1" for t in d3["tracks"])

    # Next batch excludes rec_2
    nxt = client.get(
        "/api/recommendations/next",
        params={"exclude": ["youtube:rec_2"], "seed_service": "youtube", "seed_service_id": "seed_vid"},
        headers=headers,
    )
    assert nxt.status_code == 200
    nxt_ids = {t["service_id"] for t in nxt.json()["tracks"]}
    assert "rec_1" not in nxt_ids
    assert "rec_2" not in nxt_ids

    # Similar tracks endpoint
    sim = client.get("/api/recommendations/similar/youtube/seed_vid", headers=headers)
    assert sim.status_code == 200
    assert len(sim.json()) == 3


def test_like_invalidates_wave_cache(client: TestClient, monkeypatch):
    headers = _auth_headers(client, "like_cache_user@example.com")

    # Seed initial like so the first wave is non-empty and gets cached
    init_like = client.put(
        "/api/music/tracks/youtube/seed_init/like",
        json={"title": "Init Seed", "artist": "Init Artist", "duration": 200},
        headers=headers,
    )
    assert init_like.status_code in (200, 201), init_like.text

    mock_similar = AsyncMock(
        return_value=[_make_dto(Service.YOUTUBE, "rec_a", "Rec A", "Artist A")]
    )
    mock_search = AsyncMock(return_value=SearchResultDTO(query="q", tracks=()))
    monkeypatch.setattr(aggregator, "get_similar_tracks", mock_similar)
    monkeypatch.setattr(aggregator, "search", mock_search)

    w1 = client.get("/api/recommendations/wave", headers=headers)
    assert w1.status_code == 200
    assert w1.json()["cached"] is False

    w2 = client.get("/api/recommendations/wave", headers=headers)
    assert w2.status_code == 200
    assert w2.json()["cached"] is True

    # Liking a track must invalidate the cached wave
    like_res = client.put(
        "/api/music/tracks/youtube/new_seed/like",
        json={"title": "New Seed", "artist": "New Artist", "duration": 180},
        headers=headers,
    )
    assert like_res.status_code in (200, 201), like_res.text

    w3 = client.get("/api/recommendations/wave", headers=headers)
    assert w3.status_code == 200
    assert w3.json()["cached"] is False


def test_spotify_adapter_recommendations(monkeypatch):
    from services.music.spotify import SpotifyAdapter

    adapter = SpotifyAdapter(token="test_tok")

    def fake_request(method: str, path: str, **kwargs):
        if path == "/tracks/sp_seed":
            return {"id": "sp_seed", "artists": [{"id": "art_1", "name": "Daft Punk"}]}
        if path == "/me/tracks":
            return {
                "items": [
                    {"track": {"id": "sp_seed", "name": "One More Time", "artists": [{"id": "art_1", "name": "Daft Punk"}]}}
                ]
            }
        if path == "/artists/art_1/top-tracks":
            return {
                "tracks": [
                    {
                        "id": "sp_seed",
                        "name": "One More Time",
                        "artists": [{"id": "art_1", "name": "Daft Punk"}],
                        "duration_ms": 320000,
                        "album": {"name": "Discovery", "images": []},
                    },
                    {
                        "id": "sp_rec_1",
                        "name": "Digital Love",
                        "artists": [{"id": "art_1", "name": "Daft Punk"}],
                        "duration_ms": 298000,
                        "album": {"name": "Discovery", "images": []},
                    },
                ]
            }
        return {}

    monkeypatch.setattr(adapter, "_request", fake_request)

    similar = adapter.get_similar_tracks("sp_seed", limit=10)
    assert len(similar) == 1
    assert similar[0].service_id == "sp_rec_1"
    assert similar[0].duration_ms == 298000

    personal = adapter.get_personal_recommendations(limit=10)
    assert len(personal) == 1
    assert personal[0].service_id == "sp_rec_1"


def test_rank_and_mix_penalizes_zero_duration_and_prefers_similar():
    profile = UserTasteProfile(
        user_id=1,
        artist_weights={"daft punk": 4.0},
    )
    zero_dur_home = TrackRead(
        id=1,
        track_key="youtube:home_1",
        service="youtube",
        service_id="home_1",
        title="Random Home Video",
        artist="Unknown",
        artists=["Unknown"],
        source="YT",
        sources=["YT"],
        duration=0,
        duration_ms=0,
        liked=False,
    )
    similar_track = _make_track_read("youtube", "sim_1", "Aerodynamic", "Daft Punk")

    res = rank_and_mix(
        [
            CandidateTrack(zero_dur_home, CandidateSource.PERSONAL_FEED),
            CandidateTrack(similar_track, CandidateSource.SIMILAR_TRACK),
        ],
        profile,
        seed="04.12.2026",
        limit=1,
        include_anchors=False,
    )
    assert len(res) == 1
    assert res[0].service_id == "sim_1"
