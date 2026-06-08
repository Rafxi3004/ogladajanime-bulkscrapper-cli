CLI do pobierania anime (bulk download) z ogladajanime. Jest to duża przeróbka kodu k0aziu wiec mocny propsik dla niego.

## Wymagania
- Node.js 20+
- yt-dlp w PATH
- aria2 dla podkręcenia prędkości pobierania

## Konfiguracja
W pliku `config.json` ustaw:
- `downloads_path` - katalog pobierania
- `concurrent_downloads` - ile pobrań równolegle (domyślnie 2) // w wersji interaktywnej sobie mozna wybrac
- `retry_attempts` - liczba ponowień dla błędów sieci/pobierania (domyślnie 2)
- `include_trailers` - czy brać pod uwagę trailery (domyślnie false) //jakby ktos chcial do fancy jellyfina czy cos
- `yt_dlp_socket_timeout_sec` - timeout sieci dla yt-dlp w sekundach (domyślnie 20)
- `prefer_highest_quality_per_episode` - dla każdego odcinka bierze najwyższą dostępną jakość (domyślnie false)
- `progress_output_mode` - `bar`, `json` albo `off`.
	- `bar` daje ładny terminalowy pasek.
	- `json` wypisuje zdarzenia gotowe pod GUI/QuickShell.
	- `off` wycisza postęp w terminalu.

## Uruchomienie
1. `npm install`
2. `node index.js`

Po zalogowaniu wybierasz anime, jakość i tryb bulk:
- wszystkie odcinki,
- zakres odcinków,
- wybór ręczny.

Uwaga: przy `concurrent_downloads: 2` naraz pobierają się maksymalnie 2 odcinki. Kolejne startują dopiero, gdy któryś z tych dwóch się zakończy.

## Szybki test działania
1. `npm install`
2. `node index.js`
3. Zaloguj się do serwisu i spróbuj pobrać 1 odcinek.

Jeżeli `node index.js` wyświetli błąd o braku yt-dlp, to znaczy, że komenda nie jest dostępna w PATH.

## Tryb bez promptów (jak pacman)
Przykład: wszystkie odcinki One Piece, jakość 720p:

`node index.js --non-interactive --login TWOJ_LOGIN --pass TWOJE_HASLO --anime one-piece --quality 720 --all`

Przykład: zakres odcinków 1-80:

`node index.js --non-interactive --login TWOJ_LOGIN --pass TWOJE_HASLO --anime one-piece --quality 720 --range 1-80`

Przykład: konkretne odcinki i nadpisanie równoległości:

`node index.js --non-interactive --login TWOJ_LOGIN --pass TWOJE_HASLO --anime one-piece --episodes 1,2,5-10 --concurrency 1`

Przykład: preferuj najwyższą jakość per odcinek (unikasz blokady na 480p dla całej serii):

`node index.js --non-interactive --login TWOJ_LOGIN --pass TWOJE_HASLO --anime one-piece --range 1-80 --prefer-highest`

Możesz też trzymać dane logowania w env, zamiast podawać hasło w historii terminala:

`export OGLADAJANIME_LOGIN='twoj_login'`
`export OGLADAJANIME_PASS='twoje_haslo'`
`node index.js --non-interactive --anime one-piece --quality 720 --range 1-80`

Pomoc flag:

`node index.js --help`

## TODO w v1.1
- poprawa równoległości (powyzej 2 czasami zdarzy sie 404 która dosyć mocno psuje, trzeba pare razy odpalic pobieranie zeby dociągneło brakujące odcinki które wywalą)
- limiter łącza (nie żeby był jakoś bardzo potrzebny)
- checkpoint/wznawianie sesji po przerwaniu,
- log plikowy z listą pobranych i pominiętych odcinków.
- bardziej czytelny progress bar bo potrafi sie rozjechać
- i w sumie jakby ktos potrzebowal jakiejs funkcjonalnosci to moze napisac to spróbuje dotinkerować
- aha no i zainteresowac sie "heartbeat" czyli informacja która co jakis czas jest przesyłana do hostingu z którego sie ogląda żeby nie zerwalo połączenia, na razie nie wywalało to pobierania ale jakby komus urywało w połowie albo corruptowało plik to prosze mi dac znac <3
