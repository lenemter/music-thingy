from fastapi.testclient import TestClient


def _auth_headers(client: TestClient, email: str = "trim_user@example.com") -> dict[str, str]:
    reg = client.post(
        "/api/auth/register",
        json={"email": email, "password": "StrongPassword123!", "full_name": "Trim User"},
    )
    assert reg.status_code in (200, 201), reg.text
    tok = client.post(
        "/api/auth/token",
        data={"username": email, "password": "StrongPassword123!"},
    )
    assert tok.status_code == 200, tok.text
    access_token = tok.json()["access_token"]
    return {"Authorization": f"Bearer {access_token}"}


def test_trims_require_auth(client: TestClient):
    assert client.get("/api/trims").status_code == 401
    assert client.put("/api/trims/vk/1", json={"start": 5, "end": 30}).status_code == 401
    assert client.delete("/api/trims/vk/1").status_code == 401


def test_trims_crud_validation_and_isolation(client: TestClient):
    headers_a = _auth_headers(client, "trim_a@example.com")
    headers_b = _auth_headers(client, "trim_b@example.com")

    # Invalid ranges are rejected
    assert client.put("/api/trims/yandex/10:20", json={"start": -1, "end": 10}, headers=headers_a).status_code == 422
    assert client.put("/api/trims/yandex/10:20", json={"start": 20, "end": 20}, headers=headers_a).status_code == 422
    assert client.put("/api/trims/yandex/10:20", json={"start": 25, "end": 20}, headers=headers_a).status_code == 422

    # Create trim
    create_res = client.put(
        "/api/trims/YANDEX/10:20",
        json={"start": 12.5, "end": 95.25},
        headers=headers_a,
    )
    assert create_res.status_code == 200, create_res.text
    created = create_res.json()
    assert created["track_key"] == "yandex:10:20"
    assert created["service"] == "yandex"
    assert created["service_id"] == "10:20"
    assert created["start"] == 12.5
    assert created["end"] == 95.25

    # Upsert updates existing row without duplicates
    update_res = client.put(
        "/api/trims/yandex/10:20",
        json={"start": 15.0, "end": 80.0},
        headers=headers_a,
    )
    assert update_res.status_code == 200
    assert update_res.json()["start"] == 15.0
    assert update_res.json()["end"] == 80.0

    list_a = client.get("/api/trims", headers=headers_a)
    assert list_a.status_code == 200
    assert len(list_a.json()) == 1
    assert list_a.json()[0]["track_key"] == "yandex:10:20"

    # Isolation between users
    assert client.get("/api/trims", headers=headers_b).json() == []

    # Delete is idempotent
    assert client.delete("/api/trims/yandex/10:20", headers=headers_a).status_code == 204
    assert client.delete("/api/trims/yandex/10:20", headers=headers_a).status_code == 204
    assert client.get("/api/trims", headers=headers_a).json() == []
