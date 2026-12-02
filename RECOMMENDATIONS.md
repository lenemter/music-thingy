# Система рекомендаций «Моя волна» (Backend)

Документ описывает, как на бэкенде проекта **Signal** устроена персональная система рекомендаций («Моя волна»), как собираются сигналы пользователя и по каким правилам формируется итоговый плейлист.

---

## 1. Общая архитектура

Поскольку приложение агрегирует треки из нескольких внешних источников (Яндекс Музыка, YouTube Music, VK Музыка, локальные загрузки) и не хранит глобальный каталог всех треков в собственной БД, рекомендации построены по **двухстадийной воронке**:

```
Сигналы пользователя (БД)
   │
   ▼
[1. Профиль вкусов] ──► Топ-артисты, якорные (seed) треки, фильтры (disliked / recent)
   │
   ▼
[2. Генерация кандидатов]
   ├── Персональные ленты сервисов (ЯМ ротор, YTM Home, VK Recommendations)
   ├── Похожие треки от якорных треков (в т.ч. кросс-сервисный поиск для local)
   ├── Поиск новых треков по топ-артистам
   └── Локальный co-occurrence (пересечение лайков/плейлистов между пользователями)
   │
   ▼
[3. Ранжирование и миксинг]
   ├── Дедупликация (по service:id и по нормализованным artist + title)
   ├── Фильтрация дизлайков и недавних прослушиваний (48 ч)
   ├── Скоринг + дневной jitter
   └── Диверсификация (макс. 2 трека артиста, 75% открытий / 25% знакомых якорей)
   │
   ▼
[4. Дневной кэш] ──► UserWaveCache (инвалидируется при refresh=true или dislike)
```

Основные модули:
- Модели БД: [`backend/app/models/recommendation.py`](backend/app/models/recommendation.py)
- Схемы API: [`backend/app/schemas/recommendation.py`](backend/app/schemas/recommendation.py)
- Профиль вкусов: [`backend/services/recommendations/profile.py`](backend/services/recommendations/profile.py)
- Генератор кандидатов: [`backend/services/recommendations/candidates.py`](backend/services/recommendations/candidates.py)
- Ранжировщик и миксер: [`backend/services/recommendations/ranker.py`](backend/services/recommendations/ranker.py)
- Сервис оркестрации: [`backend/services/recommendations/service.py`](backend/services/recommendations/service.py)
- Роутер API: [`backend/app/api/recommendations.py`](backend/app/api/recommendations.py)

---

## 2. Как строится профиль вкусов (`profile.py`)

Для пользователя агрегируются данные из четырёх таблиц PostgreSQL:
- `user_likes` — лайкнутые треки;
- `user_playlist_tracks` — треки в пользовательских плейлистах;
- `user_listening_history` — история прослушиваний;
- `user_track_signals` — детальный фидбек (`play_count`, `complete_count`, `skip_count`, `disliked`).

### Веса сигналов и затухание по времени

Каждому взаимодействию назначается базовый вес:

| Сигнал | Вес | Примечание |
|---|---:|---|
| Лайк (`UserLike`) | `+3.0` | Умножается на `decay` |
| Добавление в плейлист | `+2.5` | Умножается на `decay` |
| Дослушивание (`play_complete`) | `+1.5` | За каждое полное прослушивание |
| Обычный запуск в истории | `+1.0` | Базовый интерес |
| Быстрый скип (`skip`) | `-1.5` | Снижает вес трека и артиста |
| Дизлайк (`disliked=True`) | `-2.0` к артисту + **жёсткий бан трека** | Трек полностью исключается из выдачи |

Для всех временных событий применяется экспоненциальное затухание с периодом полураспада **14 дней**:

$$\text{decay}(t) = \exp\left(-\frac{\ln 2 \cdot \text{age\_days}}{14}\right)$$

На выходе профиль формирует:
1. `artist_weights` — словарь весов артистов;
2. `seed_tracks` — топ-10 самых релевантных треков пользователя для расширения;
3. `disliked_keys` — множество заблокированных треков;
4. `recent_keys` — треки, прослушанные за последние **48 часов** (cooldown, чтобы волна не повторялась);
5. `fallback_pool` — пул собственных треков пользователя на случай офлайна/холодного старта и для «якорей».

---

## 3. Откуда берутся кандидаты (`candidates.py`)

Кандидаты собираются параллельно через `asyncio.gather` (с таймаутом `MusicAggregator.REQUEST_TIMEOUT_SECONDS = 10.0` на каждый внешний запрос и мягкой деградацией при ошибках):

1. **Персональные ленты подключённых сервисов (`PERSONAL_FEED`)**
   - **Яндекс Музыка**: `rotor_station_tracks("user:onyourwave")` (при наличии токена пользователя).
   - **YouTube Music**: `get_home(limit=4)` — извлечение треков с главной страницы.
   - **VK Музыка**: `get_recommendations` с fallback на `get_popular`.

2. **Похожие треки от якорных (`SIMILAR_TRACK`)**
   Берутся топ-5 треков из `seed_tracks` (или явный `seed_track` в режиме `/next`):
   - **Яндекс Музыка**: `tracks_similar(track_id)`.
   - **YouTube Music**: `get_watch_playlist(videoId=..., radio=True)`.
   - **VK Музыка**: `get_recommendations(song_id=...)`.
   - **Локальные файлы (`local`)**: так как внешние сервисы не знают о загруженных MP3, выполняется поиск `"{artist} {title}"` в YouTube Music / Яндекс Музыке, и похожее радио строится от найденного внешнего ID.

3. **Поиск по топ-артистам (`ARTIST_SEARCH`)**
   По топ-3 артистам из `artist_weights` запрашиваются треки через `aggregator.search(...)`.

4. **Локальный Co-occurrence (`CO_OCCURRENCE`)**
   Внутри БД ищутся другие пользователи, у которых есть общие лайки или треки в плейлистах с текущим пользователем (приоритет тем, у кого ≥ 2 совпадений). Их остальные треки добавляются в пул кандидатов.

---

## 4. Ранжирование, фильтрация и миксинг (`ranker.py`)

### Фильтрация и дедупликация
- Исключаются треки из `disliked_keys`, `recent_keys` (48 ч) и переданного списка `exclude_keys`.
- Дедупликация идёт в два уровня: по `(service, service_id)` и по нормализованной паре `(primary_artist, title)` — одинаковый трек из VK и YouTube не попадёт в волну дважды.

### Формула скоринга

Для каждого кандидата вычисляется итоговый балл:

$$\text{score} = w_{\text{source}} + 0.4 \cdot \min(\text{artist\_affinity}, 8.0) + w_{\text{novelty}} + w_{\text{extra}} + \text{jitter}$$

где:
- $w_{\text{source}}$: `similar_track = 2.2`, `personal_feed = 2.0`, `co_occurrence = 1.8`, `artist_search = 1.2`;
- $w_{\text{novelty}}$: `+1.5` для нового трека (нет в `known_keys`), `+0.3` для уже знакомого;
- $\text{jitter} \in [0.0, 0.8]$ — детерминированный псевдослучайный сдвиг от `SHA-256(seed:track_key)` (гарантирует стабильность волны в течение дня и обновление на следующий день).

### Диверсификация и баланс «Новое / Знакомое»
- **Не более 2 треков одного артиста** во всей волне (`MAX_TRACKS_PER_ARTIST = 2`).
- **Никаких двух треков одного артиста подряд**.
- Пропорция **~75% новых открытий / ~25% знакомых «якорей»** из `fallback_pool` (чередуются примерно 3 к 1).
- Если внешние сервисы недоступны или пусты, волна автоматически собирается из `fallback_pool`.

---

## 5. Кэширование и API-эндпоинты

Дневная волна сохраняется в таблице `user_wave_cache` (ключ `wave_date = YYYY-MM-DD`).
- Повторные вызовы `GET /api/recommendations/wave` мгновенно отдают кэш (`"cached": true`).
- При передаче `?refresh=true` или отправке фидбека `dislike` кэш сбрасывается и волна пересобирается.

### Эндпоинты

Все эндпоинты требуют Bearer-авторизации (`get_current_active_user`).

1. **`GET /api/recommendations/wave?limit=30&refresh=false`**
   Возвращает дневную волну (`seed`, `date`, `title` по времени суток, `description`, `tracks`, `duration`, `cached`).

2. **`GET /api/recommendations/next?limit=15&exclude=youtube:id1&seed_service=youtube&seed_service_id=id0`**
   Возвращает следующую порцию треков для бесконечного воспроизведения («Моя волна»), исключая уже проигранные в текущей сессии треки (`exclude`).

3. **`GET /api/recommendations/similar/{service}/{service_id}?limit=20`**
   Возвращает список похожих треков для конкретного трека (обогащённый статусом `liked` из БД).

4. **`POST /api/recommendations/feedback`**
   Принимает события плеера:
   ```json
   {
     "service": "youtube",
     "service_id": "dQw4w9WgXcQ",
     "action": "play_complete",
     "listened_ms": 195000,
     "duration_ms": 212000,
     "title": "Track Title",
     "artist": "Artist Name"
   }
   ```
   Поддерживаемые `action`: `play_start`, `play_complete`, `skip`, `dislike`, `undislike`.
