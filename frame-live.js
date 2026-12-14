(() => {
  "use strict";

  if (window.frameLiveInstalled) return;
  window.frameLiveInstalled = true;

  const API = "https://frame-api.m-ozarovskis.workers.dev";
  const IMAGE = "https://image.tmdb.org/t/p/w780";
  const PREFIX = "frame-live-v1-";

  const feed = document.getElementById("feed");
  const grid = document.getElementById("grid");
  const search = document.getElementById("search");

  function read(name, fallback) {
    try {
      return JSON.parse(localStorage.getItem(PREFIX + name)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  // Account snapshots are separate from the existing guest storage.
  const profileURL = "https://frame-profiles.m-ozarovskis.workers.dev/v1";
  const sessionKey = PREFIX + "account";
  const groups = ["saved","watched","actors"];
  let account = null, syncing = false, syncTimer, statusText = "";
  const bytes = new TextEncoder();
  function encode64(data) {
    let str = "";
    for(let i=0;i<data.length;i+=8192) str+=String.fromCharCode(...data.slice(i,i+8192));
    return btoa(str);
  }
  const unavailable="Accounts are offline. Please try again later.";
  const invalidLogin="Check your username and password.";
  const hex = data=>Array.from(new Uint8Array(data),b=>b.toString(16).padStart(2,"0")).join("");
  async function credentials(name,password,create) {
    if(!/^[a-zA-Z0-9_.-]{3,28}$/.test(name)) throw Error("Use 3–28 letters, numbers, dots, underscores or hyphens.");
    if(create && [...password].length<9) throw Error("Use at least 9 characters for your password.");
    const id=hex(await crypto.subtle.digest("SHA-256",bytes.encode("Frame/v2/"+name.toLowerCase())));
    const url=profileURL.replace(/v1$/,"v2/"+id);
    let salt;
    if(create) salt=hex(crypto.getRandomValues(new Uint8Array(16)));
    else {
      const res=await fetch(url+"/salt",{credentials:"omit",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)}).catch(()=>null);
      if(res?.status===404) throw Error(invalidLogin);
      if(!res?.ok) throw Error(unavailable);
      salt=(await res.json()).salt;
      if(!/^[a-f0-9]{32}$/.test(salt)) throw Error(unavailable);
    }
    const key=await crypto.subtle.importKey("raw",bytes.encode(password.normalize("NFC")),"PBKDF2",false,["deriveBits"]);
    const bits=await crypto.subtle.deriveBits({name:"PBKDF2",salt:bytes.encode(id+":"+salt),iterations:600000,hash:"SHA-256"},key,256);
    return {id,salt,secret:hex(bits)};
  }
  async function exchange(code, revision, value) {
    const legacy=typeof code==="string";
    if(legacy && !/^[\w-]{32}$/.test(code)) throw Error("Check your old sign-in code.");
    const url=legacy?profileURL:profileURL.replace(/v1$/,"v2/"+code.id);
    const derive = purpose => crypto.subtle.digest("SHA-256",bytes.encode("Frame/"+(legacy?"v1/":"v2/")+purpose+"/"+(legacy?code:code.secret)));
    const key = await crypto.subtle.importKey("raw",await derive("privacy"),"AES-GCM",false,["encrypt","decrypt"]);
    const token = Array.from(new Uint8Array(await derive("access")),b=>b.toString(16).padStart(2,"0")).join("");
    const options = {headers:{Authorization:"Bearer "+token},credentials:"omit",redirect:"error",cache:"no-store",
      signal:AbortSignal.timeout(15000)};
    if(value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt({name:"AES-GCM",iv},key,bytes.encode(JSON.stringify(value)));
      if(!legacy && revision===0) options.headers["X-Frame-Salt"]=code.salt;
      options.method = "PUT";
      options.headers["If-Match"] = String(revision);
      options.body = encode64(new Uint8Array([...iv,...new Uint8Array(cipher)]));
      if(options.body.length>1000000) throw Error("Collection too large to sync.");
    }
    const res = await fetch(url,options).catch(()=>null);
    if(res?.status===429) throw Error("Too many attempts. Try again in a minute.");
    if(res?.status===401) throw Error(invalidLogin);
    if(res?.status===409) return null;
    if(res?.status===404 && !value) throw Error("Account unavailable. Check your code and try again.");
    if(!res) throw Error("Can’t reach the Frame account server. Your guest lists are safe on this device.");
    if(res.status===413) throw Error("This collection is too large. Try creating your account without importing guest lists.");
    if(!res.ok) throw Error("Account server error ("+res.status+"). Your guest lists are safe on this device.");
    const row = await res.json();
    if(!Number.isSafeInteger(row.revision)) throw Error("Invalid sync response.");
    if(value) return row.revision;
    const raw = Uint8Array.from(atob(row.data),c=>c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:raw.slice(0,12)},key,raw.slice(12));
    return {code,revision:row.revision,base:JSON.parse(new TextDecoder().decode(plain))};
  }
  function collection(name) {
    const compact = m => {
      const {id,title,year,poster,originalTitle,releaseDate,rating,runtime,watchedAt,genres,tmdbId,imdbId,ratingSource} = m;
      return {id,title,year,poster:poster===PLACEHOLDER?"":poster,originalTitle,releaseDate,rating,runtime,watchedAt,genres,tmdbId,imdbId,ratingSource,cast:m.cast?.slice(0,6)};
    };
    return {name,journal:structuredClone(journal),saved:[...savedMovies].map(id=>compact(bank.get(id)||{id})),
      watched:[...watchedRecords.values()].map(compact),
      actors:[...favoriteActors].map(id=>({id,card:actors.get(id)}))};
  }
  function installLists(data) {
    journal=structuredClone(data.journal||{});
    restoreTitles();
    const movie = m => {
      if(!bank.get(m.id)?.loaded) register({...m,poster:m.poster||PLACEHOLDER,genres:m.genres||[],cast:m.cast||[],loaded:false,hasPoster:!!m.poster});
      return bank.get(m.id);
    };
    savedMovies = new Set(data.saved.map(m=>movie(m).id));
    watchedRecords.clear();
    data.watched.forEach(m=>watchedRecords.set(m.id,{...movie(m),watchedAt:m.watchedAt}));
    rebuildWatchedAliases();
    favoriteActors.clear();
    data.actors.forEach(({id,card})=>{favoriteActors.add(id);if(card) actors.set(id,card);});
    states.clear();
    activeState = displayedState = null;
    if(ready) render();
    syncHearts();
    if($("#profile-tabs")) drawCollection();
  }
  function status(msg) {
    if(persistenceWarning) msg="Device storage unavailable · Sign-in may expire";
    statusText = msg;
    if($("#sync-status")) $("#sync-status").textContent=msg;
  }
  // IndexedDB can persist a non-exportable CryptoKey across app launches.
  // Never store the password. Rotate this key for each new sign-in.
  let deviceKey, loginId, writes=Promise.resolve(), persistenceWarning=false;
  function deviceSession(action,record) {
    return new Promise((resolve,reject)=>{
      const open=indexedDB.open("frame-device-login",1);
      open.onupgradeneeded=()=>open.result.createObjectStore("sessions");
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result;
        try {
          const tx=db.transaction("sessions",action==="read"?"readonly":"readwrite");
          const store=tx.objectStore("sessions");
          const get=store.get("active");
          get.onsuccess=()=>{
            if(action==="login") store.put(record,"active");
            // A stale tab must never recreate a signed-out session.
            if(action==="update" && get.result?.id===record.id) store.put(record,"active");
            if(action==="logout" && get.result?.id===record.id) store.delete("active");
          };
          tx.oncomplete=()=>resolve(get.result);
          tx.onabort=()=>reject(tx.error);
        } catch(error) {reject(error);}
        finally {db.close();}
      };
    });
  }
  function validSession(user) {
    return user?.code && user.base && groups.every(group=>Array.isArray(user.base[group]));
  }
  async function restoreLogin() {
    try {
      const row=await deviceSession("read");
      if(row) {
        const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:row.iv},row.key,row.data);
        const user=JSON.parse(new TextDecoder().decode(plain));
        if(validSession(user)) {
          deviceKey=row.key;
          loginId=row.id;
          return user;
        }
      }
    } catch { /* Restricted browser or missing device key. */ }
    try {
      const previous=JSON.parse(sessionStorage.getItem(sessionKey));
      if(validSession(previous)) return previous;
    } catch {}
    return null;
  }
  function cacheAccount(first=false) {
    const user=account;
    const snapshot=JSON.stringify(user);
    writes=writes.then(async()=>{
      if(user!==account) return;
      if(first || !deviceKey) {
        deviceKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
        loginId=hex(crypto.getRandomValues(new Uint8Array(16)));
        first=true;
      }
      const iv=crypto.getRandomValues(new Uint8Array(12));
      const data=await crypto.subtle.encrypt({name:"AES-GCM",iv},deviceKey,bytes.encode(snapshot));
      await deviceSession(first?"login":"update",{id:loginId,key:deviceKey,iv,data});
      persistenceWarning=false;
      try {sessionStorage.removeItem(sessionKey);} catch {}
      if(first) notifyLoginChange(loginId);
    }).catch(()=>{
      deviceKey=null;
      persistenceWarning=true;
      status("");
    });
    return writes;
  }
  function notifyLoginChange(id) {
    try { localStorage.setItem(sessionKey+"-change",id); } catch {}
  }
  function onDeviceChange(event) {
    if(event.key!==sessionKey+"-change" || event.newValue===loginId) return;
    try {sessionStorage.removeItem(sessionKey);} catch {}
    location.reload();
  }
  async function forgetLogin() {
    clearTimeout(syncTimer);
    await writes;
    if(loginId) await deviceSession("logout",{id:loginId});
    try { sessionStorage.removeItem(sessionKey); } catch {}
    account=null;
    deviceKey=null;
    loginId=null;
    notifyLoginChange("signed-out");
  }
  function queueChanges(photo) {
    if(!account) return;
    const current=account.pending || account.base;
    account.pending = typeof photo==="string"
      ? {...current,photo}
      : {...current,...collection(current.name)};
    status("Saving…");
    cacheAccount();
    clearTimeout(syncTimer);
    syncTimer=setTimeout(syncAccount,200);
  }
  function mergeJournal(base={},local={},remote={}) {
    const out={...remote};
    const different=(a,b)=>JSON.stringify(a)!==JSON.stringify(b);
    for(const k of new Set([...Object.keys(base),...Object.keys(local)])) {
      if(!different(local[k],base[k])) continue;
      if(["notes","sets","titles","hidden"].includes(k)){
        const rows=out[k]={...remote[k]};
        for(const id of new Set([...Object.keys(base[k]||{}),...Object.keys(local[k]||{})])){
          if(!different(local[k]?.[id],base[k]?.[id])) continue;
          if(local[k]?.[id]) rows[id]=local[k][id];
          else delete rows[id];
        }
      } else if(k in local) out[k]=local[k];
      else delete out[k];
    }
    return out;
  }
  // Apply local additions and removals to the latest revision, preserving other devices' changes.
  function mergeLists(base,local,remote) {
    const out = {...remote,journal:mergeJournal(base.journal,local.journal,remote.journal)};
    if(local.photo!==base.photo) out.photo=local.photo;
    for(const group of groups) {
      const rows = new Map(remote[group].map(m=>[m.id,m]));
      const before = new Set(base[group].map(m=>m.id));
      for(const row of local[group]) {
        if(!before.delete(row.id)) rows.set(row.id,row);
      }
      before.forEach(id=>rows.delete(id));
      out[group]=[...rows.values()];
    }
    return out;
  }
  async function syncAccount() {
    const user = account;
    if(!user || syncing || !ready) return;
    syncing=true;
    try {
      for(let i=0;i<5;i++) {
        const latest = await exchange(user.code);
        if(user!==account) return;
        const changed = latest.revision!==user.revision;
        const pending = user.pending;
        const merged = pending ? mergeLists(user.base,pending,latest.base) : latest.base;
        const revision = pending ? await exchange(user.code,latest.revision,merged) : latest.revision;
        if(!revision) continue;
        if(user!==account) return;
        if(user.pending!==pending) {
          user.pending=mergeLists(pending,user.pending,merged);
        } else delete user.pending;
        user.base=merged;
        user.revision=revision;
        if(changed) installLists(user.pending||merged);
        status(user.pending?"Saving…":"Synced");
        if(changed || pending || persistenceWarning) cacheAccount();
        if(!user.pending) return;
      }
      status("Sync pending · Tap to retry");
    } catch { status("Offline · Tap to retry sync"); }
    finally { syncing=false; }
  }
  async function enterAccount(user) {
    account=user;
    window.frameSignedIn=true;
    status(user.pending?"Saving…":"Synced");
    installLists(user.pending||user.base);
    await cacheAccount(true);
  }
  window.addEventListener("online",syncAccount);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden) syncAccount();});
  window.addEventListener("storage",onDeviceChange);
  const restoredLogin=restoreLogin().then(async user=>{
    if(!user) return;
    account=user;
    window.frameSignedIn=true;
    status(user.pending?"Saving…":"Synced");
    if(!deviceKey) await cacheAccount(true);
    else {try {sessionStorage.removeItem(sessionKey);} catch {}}
  });
  window.frameSignedIn=false;

  let storageWarningShown = false;

  function write(name, value) {
    if (account && ["saved-records","watched","favorite-actors","actor-cards"].includes(name)) {
      if(name==="watched"||name==="favorite-actors") queueMicrotask(queueChanges);
      return true;
    }
    try {
      localStorage.setItem(PREFIX + name, JSON.stringify(value));
      return true;
    } catch {
      if (!storageWarningShown) {
        storageWarningShown = true;
        toast("Browser storage is full or unavailable. History may not persist.");
      }
      return false;
    }
  }

  const watchedRecords = new Map(
    (Array.isArray(read("watched", [])) ? read("watched", []) : [])
      .filter(movie => movie && Number.isFinite(movie.id))
      .map(movie => [movie.id, movie])
  );
  let watchedAliases = new Set();

  const seen = new Set(read("seen", []));
  const cursors = read("cursors", {});
  const bank = new Map();
  const states = new Map();
  const detailRequests = new Map();

  let genreList = [];
  let ready = false;
  let starting = false;
  let startError = "";
  let activeState = null;
  let displayedState = null;
  let displayedView = "";
  let seenTimer;
  let searchTimer;
  let detailsVersion = 0;

  const oldSaveMovie = saveMovie;

  const style = document.createElement("style");
  style.textContent = `
    .live-end {
      padding: 45px 22px;
      text-align: center;
      color: #aaa;
      line-height: 1.7;
      grid-column: 1 / -1;
    }
    #feed > .live-end {
      min-height: 170px;
      overflow-anchor: none;
      background: #080808;
    }
    #feed > .movie + .live-end {scroll-snap-align: start}
    .live-end button {
      padding: 12px 20px;
      margin-top: 12px;
      border: 1px solid #666;
      border-radius: 24px;
      color: white;
    }
    [data-score-id] .rating {
      min-width: 3ch;
      font-variant-numeric: tabular-nums;
    }
    .live-credit {
      color: #999;
      font-size: 10px;
      line-height: 1.7;
      margin-top: 22px;
    }
  `;
  document.head.appendChild(style);

  function titleKey(movie) {
    return String(movie.title || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "") +
      ":" + String(movie.year || "");
  }

  function identityKeys(movie) {
    const keys = [titleKey(movie)];

    if (movie.tmdbId) keys.push("tmdb:" + movie.tmdbId);

    if (movie.originalTitle) {
      keys.push(titleKey({
        title: movie.originalTitle,
        year: movie.year
      }));
    }

    return keys;
  }


  function rebuildWatchedAliases() {
    watchedAliases = new Set([...watchedRecords.values()].flatMap(identityKeys));
  }

  function isWatched(movie) {
    return watchedRecords.has(movie.id) ||
      identityKeys(movie).some(key => watchedAliases.has(key));
  }

  rebuildWatchedAliases();

  const eyeIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';

  function watchedButton(movie, details = false) {
    const checked = isWatched(movie);
    return `<button class="${details ? "primary watched-details" : "action"}"
      data-watched="${movie.id}" aria-pressed="${checked}"
      aria-label="${checked ? "Unmark watched" : "Mark watched"}: ${escapeHTML(movie.title)}">
      ${details ? (checked ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg>' : eyeIcon) : '<span class="action-circle">' + eyeIcon + '</span>'}
      <span>${checked && !details ? "Watched ✓" : "Watched"}</span>
    </button>`;
  }

  const originalMovieCard = movieCard;
  movieCard = function (movie, index) {
    return originalMovieCard(movie, index).replace(
      '<div class="movie-actions">',
      '<div class="movie-actions">' + watchedButton(movie)
    );
  };

  const watchedNav = document.createElement("button");
  watchedNav.className = "nav-button";
  watchedNav.dataset.view = "watched";
  watchedNav.innerHTML = eyeIcon + '<span class="nav-text">Watched</span>' +
    '<span class="count" id="watched-count">0</span>';
  document.querySelector(".navigation").appendChild(watchedNav);

  function toggleWatched(id) {
    const movie = bank.get(id);
    if (!movie) return;
    rememberPosition();
    const removing = isWatched(movie);
    if (removing) {
      for (const [key, record] of watchedRecords) {
        if (key === id || identityKeys(record).some(alias =>
          identityKeys(movie).includes(alias))) watchedRecords.delete(key);
      }
    } else {
      watchedRecords.set(id, { ...movie, watchedAt: Date.now() });
    }
    rebuildWatchedAliases();
    const persisted = write("watched", [...watchedRecords.values()]);
    if(removing) $("#watched-notice")?.remove();
    const keepCard = view === "feed" && activeState;
    for (const state of states.values()) {
      if (state.view !== "feed" || (keepCard && state === activeState)) continue;
      const previousIndex = Math.max(0, state.items.findIndex(item =>
        item.id === state.anchor));
      state.items = state.items.filter(item => !isWatched(item));
      if (!state.items.some(item => item.id === state.anchor)) {
        state.anchor = state.items[Math.min(previousIndex, state.items.length - 1)]?.id ?? null;
      }
    }
    if (keepCard) {
      $("#watched-count").textContent = watchedRecords.size;
      const card = feed.querySelector(`.movie[data-id="${id}"]`);
      if (!removing && card && !stack.length) {
        if ($("#details-dialog").open) $("#details-dialog").close();
        const next = card.nextElementSibling;
        if (next) feed.scrollTo({top: next.offsetTop,
          behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"});
        if (!next?.matches(".movie")) loadMore(activeState);
      }
    } else {
      render();
    }
    document.querySelectorAll("[data-watched]").forEach(button => {
      const item = bank.get(Number(button.dataset.watched));
      if (item) button.outerHTML = watchedButton(item,
        button.classList.contains("watched-details"));
    });
    if(persisted && !removing) return watchedNotice(movie);
    toast(persisted
      ? removing ? "Removed from watched" : "Marked watched — hidden from your feed"
      : "Updated for this session only. Browser storage is unavailable.");
  }

  function wasSeen(movie) {
    return !!journal.hidden?.[movie.id] || identityKeys(movie).some(key => seen.has(key));
  }

  function watchedKeys() {
    const result = new Set();

    for (const id of savedMovies) {
      const movie = bank.get(id);
      if (movie) identityKeys(movie).forEach(key => result.add(key));
    }

    return result;
  }

  function isSavedMovie(movie) {
    if (savedMovies.has(movie.id)) return true;
    const keys = watchedKeys();
    return identityKeys(movie).some(key => keys.has(key));
  }

  function persistSavedRecords() {
    write(
      "saved-records",
      [...savedMovies].map(id => bank.get(id)).filter(Boolean)
    );
  }

  function register(movie) {
    const existing = bank.get(movie.id);

    if (existing) {
      // Do not replace fetched runtime/cast with a lightweight listing.
      if (!existing.loaded || movie.loaded) Object.assign(existing, movie);
      return existing;
    }

    bank.set(movie.id, movie);
    movies.push(movie);
    return movie;
  }

  function normalizeMovie(data, full = false) {
    const genres = data.genres
      ? data.genres.map(genre => genre.name)
      : (data.genre_ids || [])
          .map(id => genreList.find(genre => genre.id === id)?.name)
          .filter(Boolean);

    return {
      id: -Number(data.id),
      tmdbId: Number(data.id),
      title: data.title || data.original_title || "Untitled",
      originalTitle: data.original_title || "",
      year: (data.release_date || "").slice(0, 4),
      releaseDate: data.release_date || null,
      runtime: full && data.runtime > 0 ? data.runtime : null,
      rating: data.vote_count > 0 ? Number(data.vote_average) : null,
      ratingSource: "TMDB",
      votes: Number(data.vote_count || 0),
      genres,
      director: (data.credits?.crew || [])
        .filter(person => person.job === "Director")
        .map(person => person.name)
        .join(", "),
      cast: (data.credits?.cast || []).slice(0, 6).map(person => person.name),
      overview: data.overview || "A synopsis is not available yet.",
      poster: data.poster_path ? IMAGE + data.poster_path : PLACEHOLDER,
      posterOriginal: data.poster_path
        ? "https://image.tmdb.org/t/p/w500" + data.poster_path
        : "",
      hasPoster: Boolean(data.poster_path),
      imdbId: data.imdb_id || data.external_ids?.imdb_id || null,
      trailerVideos: data.videos?.results?.filter(t=>t.type==="Trailer").map(({key,site,type,official})=>({key,site,type,official})),
      loaded: full
    };
  }

  async function api(path, parameters = {}) {
    const url = new URL(API + path);

    for (const [key, value] of Object.entries(parameters)) {
      if (value !== null && value !== undefined && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 18000);

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        credentials: "omit"
      });

      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error("The movie service returned an unexpected response.");
      }

      if (!response.ok) {
        throw new Error(data.error || "Could not load movies.");
      }

      return data;
    } catch (error) {
      if (error.name === "AbortError") {
        throw new Error("The movie service took too long. Please retry.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function fullMovie(movie) {
    if (!movie.tmdbId || movie.loaded) return movie;

    if (!detailRequests.has(movie.tmdbId)) {
      const path="/movie/" + movie.tmdbId;
      const promise = api(path,{append_to_response:"credits,videos"})
        .catch(()=>api(path))
        .then(data => {
          rememberCredits(data);
          const updated = register(normalizeMovie(data, true));
          refreshRuntime(updated);
          if (savedMovies.has(updated.id)) persistSavedRecords();
          return updated;
        })
        .finally(() => detailRequests.delete(movie.tmdbId));

      detailRequests.set(movie.tmdbId, promise);
    }

    return detailRequests.get(movie.tmdbId);
  }

  function normalizedGenre(name) {
    return name === "Sci-Fi" ? "Science Fiction" : name;
  }

  function preferenceWeights() {
    const weights = new Map();

    for (const id of savedMovies) {
      const movie = bank.get(id);
      if (!movie) continue;

      for (const original of movie.genres || []) {
        const genre = normalizedGenre(original);
        weights.set(genre, (weights.get(genre) || 0) + 1);
      }
    }

    learnGenres(weights);
    return weights;
  }

  function preferredGenreIds() {
    return [...preferenceWeights()]
      .filter(([,n])=>n>0).sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([name]) => genreList.find(genre => genre.name === name)?.id)
      .filter(Boolean);
  }

  function tasteScore(movie,weights=preferenceWeights()) {
    const total = [...weights.values()].reduce((sum, value) => sum + Math.abs(value), 0);

    const affinity = (movie.genres || []).reduce(
      (sum, genre) => sum + (weights.get(normalizedGenre(genre)) || 0),
      0
    ) / Math.max(1, total);

    const quality = Number.isFinite(movie.rating) ? movie.rating / 10 : 0.4;
    const confidence = Math.min(1, Math.log10((movie.votes || 0) + 1) / 4);

    return actorBoost(movie) + affinity * 5 + quality + confidence * 0.3;
  }

  function rankMix(items) {
    // Alternate between preference matches and broader discoveries.
    const weights=preferenceWeights();
    const preferred = [...items].sort((a, b) => tasteScore(b,weights) - tasteScore(a,weights));
    const varied = [...items].sort(() => Math.random() - 0.5);
    const result = [];
    const used = new Set();

    while (result.length < items.length) {
      const source = result.length % 4 === 3 ? varied : preferred;
      let candidate;

      while (source.length && !candidate) {
        const next = source.shift();
        if (!used.has(next.id)) candidate = next;
      }

      if (!candidate) {
        candidate = items.find(movie => !used.has(movie.id));
      }

      if (!candidate) break;
      used.add(candidate.id);
      result.push(candidate);
    }

    return result;
  }

  function filtersForRequest() {
    const genreIds = appliedFilters.genres
      .map(normalizedGenre)
      .map(name => genreList.find(genre => genre.name === name)?.id)
      .filter(Boolean);

    return {
      "with_genres": genreIds.join("|") || undefined,
      "with_runtime.lte":
        appliedFilters.runtime === 999 ? undefined : appliedFilters.runtime,
      "with_runtime.gte":
        appliedFilters.runtime === 999 ? undefined : 1,
      "primary_release_date.gte": appliedFilters.yearFrom
        ? appliedFilters.yearFrom + "-01-01"
        : undefined,
      "primary_release_date.lte": appliedFilters.yearTo
        ? appliedFilters.yearTo + "-12-31"
        : undefined
    };
  }

  function buildSources(currentMode, query) {
    if (query) return [{ path: "/search", params: { query } }];

    const base = filtersForRequest();
    const today = localDateISO();

    if (currentMode === "upcoming") {
      const tomorrow = new Date(today + "T12:00:00Z");
      tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
      const lower = tomorrow.toISOString().slice(0, 10);

      return [{
        path: "/discover",
        params: {
          ...base,
          "primary_release_date.gte":
            base["primary_release_date.gte"] > lower
              ? base["primary_release_date.gte"]
              : lower,
          sort_by: "primary_release_date.asc"
        }
      }];
    }

    base["primary_release_date.lte"] =
      base["primary_release_date.lte"] &&
      base["primary_release_date.lte"] < today
        ? base["primary_release_date.lte"]
        : today;

    if (currentMode === "new") {
      return [{
        path: "/discover",
        params: { ...base, sort_by: "primary_release_date.desc" }
      }];
    }

    if (currentMode === "rated") {
      return [{
        path: "/discover",
        params: {
          ...base,
          "vote_count.gte": 200,
          sort_by: "vote_average.desc"
        }
      }];
    }

    const sources = [
      { path: "/discover", params: { ...base, sort_by: "popularity.desc" } },
      { path: "/discover", params: { ...base, sort_by: "vote_count.desc" } }
    ];

    const preferred = preferredGenreIds();

    if (preferred.length && !base.with_genres) {
      sources.unshift({
        path: "/discover",
        params: {
          ...base,
          with_genres: preferred.join("|"),
          sort_by: "popularity.desc"
        }
      });
    }

    const lastYear = Math.min(appliedFilters.yearTo || +today.slice(0, 4), +today.slice(0, 4));
    const firstYear = appliedFilters.yearFrom || 1870;
    for (const [youngest, oldest] of [[0, 9], [10, 29], [30, 200]]) {
      const from = Math.max(firstYear, lastYear - oldest);
      const to = lastYear - youngest;
      if (from > to) continue;
      sources.push({path: "/discover", params: {
        ...base, "primary_release_date.gte": from + "-01-01",
        "primary_release_date.lte": to === +today.slice(0, 4) ? today : to + "-12-31",
        sort_by: "popularity.desc"
      }});
    }
    return sources;
  }

  function createState() {
    const query = view === "explore" ? search.value.trim() : "";
    const key = query
      ? JSON.stringify([view, "search", query])
      : JSON.stringify([view, mode, appliedFilters]);

    if (states.has(key)) return states.get(key);

    const state = {
      key,
      view,
      mode,
      query,
      minimum: !query && (view === "feed" || view === "explore") ? Number(appliedFilters.rating) : 0,
      candidates: [],
      items: [],
      keys: new Set(),
      anchor: null,
      gridTop: 0,
      busy: false,
      error: "",
      more: !["watchlist", "watched"].includes(view),
      sources: ["watchlist", "watched"].includes(view) ? [] : buildSources(mode, query),
      sourceIndex: 0
    };

    states.set(key, state);
    return state;
  }

  function sourceKey(source) {
    const pairs = Object.entries(source.params)
      .filter(([, value]) => value !== undefined)
      .sort((a, b) => a[0].localeCompare(b[0]));

    return JSON.stringify([source.path, pairs]);
  }

  function nextSource(state) {
    for (let count = 0; count < state.sources.length; count++) {
      const source = state.sources[state.sourceIndex % state.sources.length];
      state.sourceIndex++;

      const key = sourceKey(source) + (state.minimum ? "/imdb/" + state.minimum : "");

      // Search and sorted screens start at page one in a new session.
      const persistent = state.view === "feed" && state.mode === "picks";
      const cursor = persistent
        ? (cursors[key] || { page: 1, done: false })
        : (source.cursor || { page: 1, done: false });

      if (!cursor.done) return { source, key, cursor, persistent };
    }

    return null;
  }

  function rememberPosition() {
    if (!displayedState) return;

    if (displayedView === "feed") {
      const cards = [...feed.querySelectorAll(".movie")];
      const current = cards.reduce((nearest, card) => {
        if (!nearest) return card;

        return Math.abs(card.offsetTop - feed.scrollTop) <
          Math.abs(nearest.offsetTop - feed.scrollTop)
            ? card
            : nearest;
      }, null);

      if (current) displayedState.anchor = Number(current.dataset.id);
    } else {
      displayedState.gridTop = grid.scrollTop;
    }
  }

  function recordVisible() {
    if (view !== "feed" || !activeState || displayedState !== activeState ||
        document.hidden || !feed.clientHeight) return;
    const items = activeState.items;
    const at = Math.round(feed.scrollTop / feed.clientHeight);
    if (!items[at]) return;
    const before = activeState.visibleIndex ?? at;
    let changed = false;
    for (let i = Math.min(at, before); i <= Math.max(at, before); i++) {
      if (!items[i]) continue;
      (activeState.visited ||= new Set()).add(items[i].id);
      for (const key of identityKeys(items[i])) {
        if (!seen.has(key)) { seen.add(key); changed = true; }
      }
    }
    activeState.visibleIndex = at;
    if (changed) write("seen", [...seen]);
  }

  window.addEventListener("pagehide", recordVisible);

  function scheduleSeen() {
    recordVisible();
    clearTimeout(seenTimer);

    if (view !== "feed" || !activeState || document.hidden) return;

    seenTimer = setTimeout(() => {
      if (view !== "feed" || document.hidden) return;

      const bounds = feed.getBoundingClientRect();
      const cards = [...feed.querySelectorAll(".movie")];

      const card = cards.find(element => {
        const rect = element.getBoundingClientRect();
        const visible = Math.max(
          0,
          Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top)
        );
        return visible >= bounds.height * 0.65;
      });

      if (!card) return;

      const movie = bank.get(Number(card.dataset.id));
      if (!movie) return;



      activeState.anchor = movie.id;
      fillSummary(card, movie);
      hydrateVisible(movie.id).finally(() => fillSummary(card, movie));
      // Warm only the next poster after the swipe settles.
      const next = card.nextElementSibling;
      if (!prefs.saver && next?.matches(".movie")) hydrateVisible(Number(next.dataset.id));
    }, 300);
  }

  function fillSummary(card, movie) {
    const summary = card.querySelector(".wide-summary");
    if (!summary || !card.isConnected || !summary.getClientRects().length) return;
    const extras = filmExtras.get(movie.id);
    const cast = (extras?.cast?.length ? extras.cast : (movie.cast || []).map(name => ({name}))).slice(0,3);
    const signature = JSON.stringify([movie.overview,cast.map(p=>p.id || p.name)]);
    if (summary.dataset.content === signature) return;
    summary.dataset.content = signature;
    summary.innerHTML = (movie.overview ? '<p>'+escapeHTML(movie.overview)+'</p>' : "") +
      (cast.length ? '<div class="wide-cast">'+cast.map(person => {
        const image = person.profile_path ? '<img loading="lazy" alt="" src="https://image.tmdb.org/t/p/w185'+escapeHTML(person.profile_path)+'">' : "";
        return '<button aria-label="'+escapeHTML(person.name)+'">'+image+'<span>'+escapeHTML(person.name)+'</span></button>';
      }).join("")+'</div>' : "");
    summary.querySelectorAll("button").forEach((button,i) => {
      button.onclick = () => {
        noteActor(cast[i], movieFromCredit(movie,cast[i].character,extras));
        showPerson(actorKey(cast[i]));
      };
    });
  }

  function refreshRuntime(movie, failed = false) {
    const selector = '.movie[data-id="' + movie.id + '"] .runtime';
    for (const el of feed.querySelectorAll(selector)) {
      const label = failed ? "Runtime unavailable" : minutesLabel(movie.runtime);
      if (el.textContent.trim() !== label) el.innerHTML = icon("clock") + label;
    }
  }

  async function hydrateVisible(id) {
    const movie = bank.get(id);
    if (!movie?.tmdbId) return;
    if (movie.loaded) { refreshRuntime(movie); return loadRating(movie); }
    try {
      return loadRating(await fullMovie(movie));
    } catch {
      refreshRuntime(movie, true);
    }
  }

  function endMarkup(state) {
    const message = state.busy
      ? (state.minimum ? "Checking IMDb ratings…" : "Finding more films…")
      : state.error
        ? state.error
        : state.more
          ? (state.minimum && !state.items.length ? "No matches in this batch. Try more films or lower the IMDb minimum." : "Keep discovering.")
          : ["watchlist","watched"].includes(state.view) && !state.items.length && libraryTools.message
            ? libraryTools.message
          : ["watchlist","watched"].includes(state.view) && !state.items.length && search.value.trim()
            ? "No films match your search. Try another title or genre."
          : state.view === "watched"
            ? state.items.length ? "Your watched movies are kept here." : "No watched movies found. Tap the eye on a film to mark it watched."
          : state.view === "watchlist"
            ? "Your saved films are kept here."
            : state.query
              ? state.items.length
                ? "You’ve reached the end of these search results."
                : "No movies found. Try the original title or check the spelling."
              : "You’ve reached the end of this selection. Try another mix or broader filters.";

    return `
      <div class="live-end">
        ${escapeHTML(message)}
        ${!state.busy && (state.more || state.error)
          ? '<br><button data-live-more>Load more films</button>'
          : ""}
      </div>
    `;
  }

  // Limit grid work to tiles that stay visible, with two lookups at a time.
  let gridVersion=0, gridTimer, gridBusy=0;
  const queuedTiles=new Set();
  async function drainTiles() {
    while (gridBusy<2 && queuedTiles.size && !grid.hidden && !document.hidden) {
      const tile=queuedTiles.values().next().value;
      queuedTiles.delete(tile);
      const id=Number(tile.dataset.scoreId);
      if (!tile.isConnected || scores.get(id)?.expires>Date.now() || pauseRatingsUntil>Date.now()) continue;
      gridBusy++;
      hydrateVisible(id).finally(()=>{gridBusy--;drainTiles();});
    }
  }
  let tileObserver;
  function watchTiles() {
    tileObserver?.disconnect();
    clearTimeout(gridTimer);
    queuedTiles.clear();
    const version=++gridVersion;
    if (grid.hidden || typeof IntersectionObserver==="undefined") return;
    tileObserver=new IntersectionObserver(entries=>{
      if(version!==gridVersion) return;
      for(const entry of entries) {
        if(entry.isIntersecting) queuedTiles.add(entry.target);
        else queuedTiles.delete(entry.target);
      }
      clearTimeout(gridTimer);
      gridTimer=setTimeout(drainTiles,450);
    },{root:grid});
    grid.querySelectorAll(".tile-score").forEach(tile=>tileObserver.observe(tile));
  }

  // A restored tab can have a pixel offset from a different viewport height.
  // Align only on initial layout or restore, never during a user's swipe.
  let alignmentFrame = 0;
  function cancelAlignment() {
    cancelAnimationFrame(alignmentFrame);
    alignmentFrame = 0;
  }
  function alignOnOpen() {
    cancelAlignment();
    if (view !== "feed" || document.hidden || !feed.clientHeight) return;
    const index = Math.round(feed.scrollTop / feed.clientHeight);
    const card = feed.children[index];
    if (!card?.classList.contains("movie")) return;
    alignmentFrame = requestAnimationFrame(() => {
      alignmentFrame = 0;
      if (view !== "feed" || document.hidden || !feed.clientHeight || card.parentElement !== feed) return;
      if (Math.abs(feed.scrollTop - card.offsetTop) > 0.5)
        feed.scrollTo({top:card.offsetTop, behavior:"instant"});
    });
  }
  window.addEventListener("pageshow", alignOnOpen);
  document.addEventListener("visibilitychange", alignOnOpen);
  for (const type of ["wheel", "pointerdown", "touchstart", "keydown"])
    window.addEventListener(type, cancelAlignment, {capture:true, passive:true});

  function paint(state) {
    if (state !== activeState) return;

    rememberPosition();

    const target = view === "feed" ? feed : grid;
    const previousBehavior = target.style.scrollBehavior;
    target.style.scrollBehavior = "auto";

    target.innerHTML = state.items.map((movie, index) =>
      view === "feed" ? movieCard(movie, index) : movieTile(movie)
    ).join("") + endMarkup(state);

    filteredMovies = state.items;
    renderedCount = state.items.length;

    if (view === "feed") {
      const anchor = state.anchor == null
        ? null
        : feed.querySelector(`.movie[data-id="${state.anchor}"]`);

      feed.scrollTop = anchor?.offsetTop ?? 0;
      if (state.items.length) alignOnOpen();
    } else {
      grid.scrollTop = state.gridTop;
    }

    watchTiles();
    target.style.scrollBehavior = previousBehavior;
    displayedState = state;
    displayedView = view;

    scheduleSeen();
  }

  function updateEnd(state) {
    if (state !== activeState) return;
    const target = view === "feed" ? feed : grid;
    const previous = target.querySelector(".live-end");

    if (previous) previous.outerHTML = endMarkup(state);
    else target.insertAdjacentHTML("beforeend", endMarkup(state));
  }

  function localFilter(movie) {
    if (
      appliedFilters.genres.length &&
      !movie.genres.some(genre =>
        appliedFilters.genres.map(normalizedGenre).includes(genre)
      )
    ) return false;

    const year = Number(movie.year);
    if (appliedFilters.yearFrom && year < appliedFilters.yearFrom) return false;
    if (appliedFilters.yearTo && year > appliedFilters.yearTo) return false;

    if (
      (appliedFilters.yearFrom || appliedFilters.yearTo) &&
      !movie.year
    ) return false;

    return true;
  }

  function publishMovies(state) {
    // Replace the initial loader outright so it cannot pull the feed to the end.
    if (state === activeState && displayedState === state && view === "feed" && renderedCount > 0) {
      const first = renderedCount;
      const footer = feed.querySelector(".live-end");
      if (!footer) return paint(state);
      footer.outerHTML = state.items.slice(first)
        .map((movie, i) => movieCard(movie, first + i)).join("") + endMarkup(state);
      renderedCount = state.items.length;
      filteredMovies = state.items;
      scheduleSeen();
    } else {
      paint(state);
    }
  }

  async function checkCandidates(state) {
    const start = state.items.length;
    let ratingFailure = false;
    // Keep unchecked films for the next scroll. Never display an unverified match.
    for (let batch = 0; batch < 5 && state.candidates.length && state.items.length-start < 6; batch++) {
      if (activeState !== state || states.get(state.key) !== state) return;
      if (pauseRatingsUntil > Date.now()) break;
      const group = state.candidates.slice(0,4);
      const results = await Promise.all(group.map(async movie => {
        try {
          const film = movie.imdbId ? movie : await fullMovie(movie);
          if (!film.imdbId) return false;
          if (await loadRating(film) === false) ratingFailure = true;
          const score = displayScore(film);
          return score.ratingSource === "IMDb" && Number.isFinite(score.rating) &&
            score.rating >= state.minimum;
        } catch { ratingFailure = true; return false; }
      }));
      if (activeState !== state || states.get(state.key) !== state) return;
      if (pauseRatingsUntil > Date.now()) break;
      state.candidates.splice(0,group.length);
      const matches = group.filter((movie,i) => results[i] &&
        (state.view !== "feed" || !(isWatched(movie) || isSavedMovie(movie) || wasSeen(movie))));
      if (matches.length) {
        state.items.push(...matches);
        publishMovies(state);
      }
    }
    if (pauseRatingsUntil > Date.now() || (ratingFailure && start === state.items.length)) {
      state.error = "IMDb ratings are unavailable. Try again later or set the minimum to Any.";
    }
  }

  async function loadMore(state) {
    if (!ready || state.busy || !state.more) return;

    state.busy = true;
    state.error = "";
    updateEnd(state);

    try {
      // Bound each loading operation so restrictive filters cannot
      // cause an endless burst of requests.
      const mix = state.mode === "picks" && !state.query;
      const destination = state.minimum ? state.candidates : state.items;
      const collected = [];
      let added = 0;

      const attempts = state.minimum && state.candidates.length ? 0 : 6;
      for (let attempt = 0; attempt < attempts && (added < 12 || (mix && attempt < 3)); attempt++) {
        const next = nextSource(state);

        if (!next) {
          state.more = false;
          break;
        }

        const { source, key, cursor, persistent } = next;
        const page = cursor.page;
        const data = await api(source.path, { ...source.params, page });
        if (!states.has(state.key) || states.get(state.key) !== state) return;
        const incoming = [];

        for (const raw of data.results || []) {
          if (raw.adult || (!state.query && !raw.poster_path)) continue;

          let movie = register(normalizeMovie(raw));
          if (state.keys.has(movie.id)) continue;
          if (!state.query && !localFilter(movie)) continue;

          if (state.view === "feed") {
            if (isWatched(movie) || isSavedMovie(movie) || wasSeen(movie)) continue;
          }

          // Deduplicate aliases within the current queue.
          const aliases = identityKeys(movie);
          if (aliases.some(alias => state.keys.has(alias))) continue;

          state.keys.add(movie.id);
          aliases.forEach(alias => state.keys.add(alias));
          incoming.push(movie);
        }

        const nextCursor = {
          page: page + 1,
          done: page >= Math.min(Number(data.total_pages || 0), 500)
        };

        if (persistent) {
          cursors[key] = nextCursor;
          write("cursors", cursors);
        } else {
          source.cursor = nextCursor;
        }

        collected.push(...incoming);
        added += incoming.length;
        if (!mix) destination.push(...incoming);
      }

      if (mix) {
        const sorted = rankMix(collected);
        const year = new Date().getFullYear();
        const eras = [[], [], []];
        for (const movie of sorted) {
          const age = year - Number(movie.year);
          eras[age < 10 ? 0 : age < 30 ? 1 : 2].push(movie);
        }
        if (!appliedFilters.yearFrom && !appliedFilters.yearTo && eras[0].length + eras[1].length) {
          eras[2] = eras[2].slice(0, Math.ceil((eras[0].length + eras[1].length) / 3));
        }
        while (eras.some(group => group.length)) {
          for (const era of [0, 1, 0, 2, 1]) {
            if (eras[era].length) destination.push(eras[era].shift());
          }
        }
      }
      if (state.minimum) {
        if (state.candidates.length) state.more = true;
        await checkCandidates(state);
      } else publishMovies(state);
    } catch (error) {
      state.error = error.message || "Could not load movies. Please retry.";
    } finally {
      state.busy = false;
      updateEnd(state);
    }
  }

  function setupFilters() {
    yearBounds = {
      min: 1870,
      max: new Date().getFullYear() + 3
    };

    for (const selector of ["#year-from", "#year-to"]) {
      $(selector).min = yearBounds.min;
      $(selector).max = yearBounds.max;
    }

    $("#minimum-year-label").textContent = yearBounds.min;
    $("#maximum-year-label").textContent = yearBounds.max;

    appliedFilters.genres = appliedFilters.genres
      .map(normalizedGenre)
      .filter(name => genreList.some(genre => genre.name === name));

    $("#genres").innerHTML = genreList.map(genre => `
      <button data-genre="${escapeHTML(genre.name)}" aria-pressed="false">
        ${escapeHTML(genre.name)}
      </button>
    `).join("");

    $$("#genres button").forEach(button => {
      button.onclick = () => {
        const genre = button.dataset.genre;

        if (selectedGenres.has(genre)) selectedGenres.delete(genre);
        else selectedGenres.add(genre);

        button.classList.toggle("selected", selectedGenres.has(genre));
        button.setAttribute("aria-pressed", String(selectedGenres.has(genre)));
      };
    });

    document.querySelector('label[for="rating-filter"] span').textContent =
      "Minimum IMDb rating";

    $("#rating-filter").setAttribute("aria-label", "Minimum IMDb rating");

    search.placeholder = "Search movie titles";
    syncFilters();
  }

  async function start() {
    if (starting || ready || !movies.length) return;

    starting = true;
    startError = "";

    // Retain the old catalog so existing watchlist IDs still work.
    movies.forEach(movie => bank.set(movie.id, movie));

    await restoredLogin;
    if(!account) restoreTitles();
    if(account) installLists(account.pending||account.base);
    if(!prefs.saver) [...favoriteActors].reverse().slice(0,3).forEach(actorIds);
    watchedRecords.forEach(movie => register(movie));

    for (const movie of account ? [] : read("saved-records", [])) {
      if (movie && Number.isFinite(movie.id)) register(movie);
    }

    feed.innerHTML =
      '<div class="empty"><h2><span class="opening">frame<span>.</span></span></h2></div>';

    try {
      const data = await api("/genres");
      genreList = data.genres || [];

      if (!genreList.length) throw new Error("The genre list could not load.");

      setupFilters();
      persistSavedRecords();
      ready = true;
      syncAccount();

      render();

      const shared = location.hash.match(/^#movie=(-?\d+)$/);
      if (shared) openDetails(Number(shared[1]));
    } catch (error) {
      startError = error.message;
      feed.innerHTML = `
        <div class="empty">
          <h2>Couldn’t connect yet.</h2>
          <p>${escapeHTML(startError)}</p>
          <button data-live-retry>Retry connection</button>
        </div>
      `;
    } finally {
      starting = false;
    }
  }

  // Share each list's selection between its main view and Profile.
  const listFilters = {watchlist: defaultFilters(), watched: defaultFilters()};
  const checkedFilms = new Map();

  function matchesLibrary(movie, filters) {
    const year = Number(movie.year);
    if (filters.yearFrom && !(year >= filters.yearFrom)) return false;
    if (filters.yearTo && !(year > 0 && year <= filters.yearTo)) return false;
    if (filters.runtime !== 999 && !(movie.runtime > 0 && movie.runtime <= filters.runtime)) return false;
    return !filters.rating || displayScore(movie).rating >= filters.rating;
  }

  // Load missing metadata in small batches only while this list is visible.
  function checkLibrary(tools, key, pending, filters) {
    clearTimeout(tools.checkTimer);
    const token = tools.checkToken = {};
    if (!pending.length) return;
    tools.checkTimer = setTimeout(async () => {
      const visible = () => token === tools.checkToken && tools.isConnected && !tools.hidden &&
        listFilters[key] === filters && (tools !== libraryTools || !filmDialog.open);
      if (!visible()) return;
      await Promise.all(pending.slice(0,4).map(async movie => {
        try {
          const needsRuntime = (filters.runtime !== 999 || sortBy[key]==="duration") && !movie.runtime;
          const film = needsRuntime || !movie.imdbId ? await fullMovie(movie) : movie;
          if ((filters.rating || sortBy[key]==="imdb") && (filters.runtime === 999 || (film.runtime > 0 && film.runtime <= filters.runtime)))
            await loadRating(film);
        } catch { /* Leave unavailable values out of constrained results. */ }
        checkedFilms.set(movie.id, {rating:!!filters.rating || sortBy[key]==="imdb", until:Date.now()+60000});
      }));
      if (!visible()) return;
      if (tools === libraryTools) render();
      else drawCollection();
    }, 180);
  }
  const libraryTools = document.createElement("div");
  libraryTools.className = "collection-tools";
  libraryTools.hidden = true;
  $("#search-wrapper").after(libraryTools);

  function filterCollection(key, all, tools, refresh, query = "") {
    const genresOf = movie => (movie.genres || []).map(normalizedGenre);
    const choices = [...new Set(all.flatMap(genresOf))].filter(Boolean).sort();
    const filters = listFilters[key];
    filters.genres = filters.genres.filter(g => choices.includes(g));
    const genre = filters.genres[0];
    const count = [genre, filters.rating, filters.runtime !== 999, filters.yearFrom || filters.yearTo].filter(Boolean).length;
    const candidates = all.filter(movie =>
      (!genre || genresOf(movie).some(g => filters.genres.includes(g))) &&
      (!query || [movie.title, movie.director, ...(movie.genres || []), ...(movie.cast || [])]
        .join(" ").toLowerCase().includes(query))
    ).map(movie => bank.get(movie.id) || movie);
    const pending = candidates.filter(movie => {
      const checked = checkedFilms.get(movie.id);
      if (checked?.until > Date.now() && (!(filters.rating || sortBy[key]==="imdb") || checked.rating)) return false;
      if (filters.yearFrom && !(Number(movie.year) >= filters.yearFrom)) return false;
      if (filters.yearTo && !(movie.year > 0 && movie.year <= filters.yearTo)) return false;
      if (filters.runtime !== 999 && movie.runtime > filters.runtime) return false;
      if ((filters.runtime !== 999 || sortBy[key]==="duration") && !movie.runtime && movie.tmdbId && !movie.loaded) return true;
      return (filters.rating || sortBy[key]==="imdb") && (movie.tmdbId || movie.imdbId) && !displayScore(movie).rating &&
        !(scores.get(movie.id)?.expires > Date.now()) && pauseRatingsUntil <= Date.now();
    });
    checkLibrary(tools, key, pending, filters);
    const matches = candidates.filter(movie => matchesLibrary(movie, filters));
    const missing = candidates.some(m => (filters.rating && !displayScore(m).rating) ||
      (filters.runtime !== 999 && !m.runtime));
    tools.message = pending.length ? "Checking films…" : count && all.length ?
      "No matches. Try adjusting your filters." + (missing ? " Some films have missing ratings or durations." : "") : "";
    tools.hidden = !all.length;
    tools.innerHTML = `
      <button class="list-filters" aria-label="Filters" aria-haspopup="dialog" aria-pressed="${!!count}">
        ${icon("sliders")}Filters${count ? ' · '+count : ''}
      </button>
      <span role="status">${pending.length ? "Checking…" : matches.length + (matches.length === 1 ? " film" : " films")}</span>`;
    const trigger = tools.querySelector(".list-filters");
    trigger.onclick = () => openFilters({
      title:key === "watched" ? "Watched" : "Watchlist", choices, getTrigger:() => tools.querySelector(".list-filters"), values:filters,
      apply(next) {
        listFilters[key] = next;
        refresh();
        tools.querySelector(".list-filters").focus({preventScroll:true});
      }
    });
    return orderLibrary(matches,key,tools,refresh);
  }

  // Replace the old renderer and its position-fix wrapper.
  render = function () {
    if (!ready) {
      start();
      return;
    }

    rememberPosition();
    clearTimeout(seenTimer);
    paginationObserver?.disconnect();

    document.body.dataset.view = view;
    feed.hidden = view !== "feed";
    grid.hidden = view === "feed";
    $("#search-wrapper").hidden = view === "feed";

    $("#page-title").textContent = {
      feed: "For you",
      explore: "Explore",
      watchlist: "Your watchlist",
      watched: "Watched"
    }[view];

    $("#release-note").hidden = true;

    $$(".nav-button").forEach(button => {
      button.classList.toggle("active", button.dataset.view === view);
    });

    $$("[data-mode]").forEach(button => {
      button.classList.toggle("active", button.dataset.mode === mode);
    });

    $("#saved-count").textContent = savedMovies.size;
    $("#watched-count").textContent = watchedRecords.size;
    const isList = view === "watchlist" || view === "watched";

    $("#filter-button").hidden = isList;
    $("#restart-button").hidden = isList;
    libraryTools.hidden = !isList;

    const browsing=view==="explore" && !search.value.trim() && !appliedFilters.genres.length && !appliedFilters.rating &&
      appliedFilters.runtime===999 && !appliedFilters.yearFrom && !appliedFilters.yearTo;
    $(".tabs").hidden=isList||view==="explore";
    grid.classList.toggle("shelves",browsing);
    if(browsing) {
      displayedState=activeState=null;
      filteredMovies=[];
      drawExplore();
      return;
    }
    const state = createState();

    if (isList) {
      const all = (view === "watched"
        ? [...watchedRecords.values()].sort((a, b) => (b.watchedAt || 0) - (a.watchedAt || 0))
        : [...savedMovies].map(id => bank.get(id))).filter(Boolean);
      state.items = filterCollection(view, all, libraryTools, () => {
        grid.scrollTop = 0;
        render();
      }, search.value.trim().toLowerCase());
      state.more = false;
    } else if (view === "feed") {
      // A saved movie disappears when returning to the feed.
      // Saving the visible card itself does not abruptly move the screen.
      state.items = state.items.filter(movie => !isWatched(movie) && !isSavedMovie(movie) &&
        !journal.hidden?.[movie.id] && (!wasSeen(movie) || state.visited?.has(movie.id)));

      if (!state.items.some(movie => movie.id === state.anchor)) {
        state.anchor = state.items[0]?.id ?? null;
      }
    }

    activeState = state;
    displayedState = null;
    state.visibleIndex = null;
    paint(state);

    if (!state.items.length && state.more) loadMore(state);
  };

  appendBatch = function () {
    if (activeState) loadMore(activeState);
  };

  shuffleCatalog = function () {
    recordVisible();
    rememberPosition();
    states.clear();
    activeState = null;
    displayedState = null;
    // Deliberately preserve history and source page cursors.
  };

  // Keep the original discovery score for ranking.
  const scores = new Map(), ratingRequests = new Map();
  let pauseRatingsUntil = 0;
  const cacheName = "frame-imdb-scores-v1";
  try {
    const rows = JSON.parse(localStorage.getItem(cacheName) || "[]");
    for (const [id,rating,expires] of rows.slice(-300)) {
      if (Number.isSafeInteger(id) && Number.isFinite(rating) && rating>=1 && rating<=10 &&
          Number.isFinite(expires) && expires>Date.now()) {
        scores.set(id,{rating,ratingSource:"IMDb",expires});
      }
    }
  } catch { /* Storage is optional. */ }

  function displayScore(movie) {
    const cached = scores.get(movie.id);
    if (cached?.expires > Date.now()) return cached;
    if (movie.ratingSource==="IMDb" || (!movie.tmdbId && movie.id>=0 && !movie.ratingSource)) return movie;
    return {rating:null,ratingSource:"IMDb"};
  }

  function scoreText(score) {
    return Number.isFinite(score.rating) ? ratingLabel(score) : "—";
  }

  async function loadRating(movie) {
    const key = movie.imdbId;
    if (!/^tt[0-9]{7,10}$/.test(key) || !Number.isSafeInteger(movie.id) ||
        pauseRatingsUntil > Date.now() || scores.get(movie.id)?.expires > Date.now()) return;
    if (ratingRequests.has(key)) return ratingRequests.get(key);
    const task = api("/imdb/" + key).then(data => {
      const rating = data.imdbRating;
      if (data.imdbID !== key) return;
      if (!Number.isFinite(rating) || rating < 1 || rating > 10) {
        scores.set(movie.id,{rating:null,ratingSource:"IMDb",expires:Date.now()+3600000});
        return;
      }
      scores.set(movie.id,{rating,ratingSource:"IMDb",expires:Date.now()+86400000});
      try {
        const rows = Array.from(scores, ([id,s])=>[id,s.rating,s.expires]).slice(-300);
        localStorage.setItem(cacheName,JSON.stringify(rows));
      } catch { /* In-memory caching still works. */ }
      for (const row of document.querySelectorAll('[data-score-id="'+movie.id+'"]')) {
        if (row.classList.contains("tile-score")) {
          row.textContent="IMDb "+rating.toFixed(1);
          continue;
        }
        row.querySelector(".rating").textContent=rating.toFixed(1);
      }
    }).catch(error=>{
      if (/daily limit/i.test(error.message)) pauseRatingsUntil=Date.now()+3600000;
      else if (/endpoint not found|key activation|OMDB_API_KEY/i.test(error.message)) pauseRatingsUntil=Date.now()+60000;
      return false;
    }).finally(()=>ratingRequests.delete(key));
    ratingRequests.set(key,task);
    return task;
  }

  movieMetadata = function (movie) {
    const score = displayScore(movie);
    const runtime = movie.tmdbId && !movie.loaded
      ? "Runtime loading…"
      : minutesLabel(movie.runtime);

    return `
      <div class="metadata" data-score-id="${Number(movie.id)}">
        <span class="imdb">IMDb</span>
        <strong class="rating">${scoreText(score)}</strong>
        <span class="out-of">/ 10</span>
        <span class="movie-year">${escapeHTML(movie.year || "TBA")}</span>
        <span class="runtime">${icon("clock")}${runtime}</span>
      </div>
    `;
  };

  movieTile = function (movie) {
    const score = displayScore(movie);
    return `
      <button class="movie-tile" data-details="${movie.id}">
        <img ${posterAttributes(movie)}
          alt="${escapeHTML(movie.title)} poster" loading="lazy">
        <strong>${escapeHTML(movie.title)}</strong>
        <small>
          <span class="tile-score" data-score-id="${Number(movie.id)}">IMDb ${scoreText(score)}</span> · ${escapeHTML(movie.year || "TBA")}
          ${movie.runtime ? " · " + minutesLabel(movie.runtime) : ""}${personalLabel(movie)}
        </small>
      </button>
    `;
  };

  releaseLabel = function (movie) {
    if (!movie.tmdbId) return movie.director || "";

    if (!movie.releaseDate) return "Release date TBA";

    const date = new Date(movie.releaseDate + "T12:00:00")
      .toLocaleDateString("en-GB", {
        day: "numeric", month: "short", year: "numeric"
      });

    return `${isUpcoming(movie) ? "Coming" : "Released"} ${date}`;
  };

  saveMovie = function (id, forceSave = false) {
    oldSaveMovie(id, forceSave);
    queueChanges();
    persistSavedRecords();

    // Remove saved titles from other queued feeds, but leave the
    // currently displayed card in place until the user moves on.
    for (const state of states.values()) {
      if (state.view !== "feed" || state === activeState) continue;
      state.items = state.items.filter(movie => !isWatched(movie) && !isSavedMovie(movie));
    }
  };

  // Keep the full credits out of the watchlist and watched storage.
  const filmExtras = new Map();
  const favoriteActors = new Set(read("favorite-actors", []));
  // Preserve v8 likes. Store compact snapshots separately from movie data.
  const actors = new Map(read("actor-cards", []));
  const actorKey = p => String(p.id || p.name);
  const personCache = new Map();
  function storeActors() {
    write("actor-cards", [...favoriteActors].filter(id => actors.has(id)).map(id => [id,actors.get(id)]));
  }
  function noteActor(p, film) {
    const key = actorKey(p);
    const old = actors.get(key);
    const card = {id:p.id, name:p.name || old?.name, profile_path:p.profile_path || old?.profile_path,
      film:film || old?.film};
    actors.set(key,card);
    if (favoriteActors.has(key) && (!old?.name || (!old.profile_path && card.profile_path))) storeActors();
  }

  const peopleNav = document.createElement("button");
  peopleNav.className = "nav-button";
  peopleNav.setAttribute("aria-label","Profile");
  peopleNav.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="7" r="4"/><path d="M4 21a8 7 0 0 1 16 0"/></svg><span class="nav-text">Profile</span>';
  $(".navigation").append(peopleNav);
  const filmDialog = $("#details-dialog");
  const contentPane = $("#details-content");
  const stack = [];
  const previous = document.createElement("button");
  previous.className = "back-pill actor-back";
  previous.hidden = true;
  previous.setAttribute("aria-label","Back");
  previous.innerHTML = icon("arrow") + "Back";
  filmDialog.prepend(previous);

  function pushPage() {
    stopTrailer();
    ++detailsVersion;
    if (filmDialog.open) {
      stack.push({nodes:[...contentPane.childNodes], top:contentPane.scrollTop,
        strips:[...contentPane.querySelectorAll(".cast-strip")].map(el=>[el,el.scrollLeft])});
    }
    contentPane.replaceChildren();
    filmDialog.classList.add("film-page");
    previous.hidden = !stack.length;
    if (!filmDialog.open) filmDialog.showModal();
    contentPane.scrollTop = 0;
  }
  previous.onclick = () => {
    if (!stack.length) return;
    ++detailsVersion;
    stopTrailer();
    $(".people")?.dispose?.();
    const page = stack.pop();
    contentPane.replaceChildren(...page.nodes);
    previous.hidden = !stack.length;
    if ($("#profile-tabs")) drawCollection();
    $(".people")?.resume?.();
    syncHearts();
    contentPane.scrollTop = page.top;
    page.strips.forEach(([el,x]) => el.scrollLeft=x);
  };
  filmDialog.addEventListener("close", () => {
    if ($("#filters").parentElement === filmDialog) closeFilters();
  });
  filmDialog.addEventListener("cancel", e => {
    if (!$("#filters").hidden) { e.preventDefault(); closeFilters(); return; }
    if (stack.length) {e.preventDefault();previous.click();}
  });
  filmDialog.addEventListener("close",()=>{ $(".people")?.dispose?.();
    for(const entry of stack) entry.nodes.forEach(node=>node.dispose?.());
    stack.length=0;previous.hidden=true;
    if (view === "watchlist" || view === "watched") render();
  });
  function syncHearts() {
    for (const button of contentPane.querySelectorAll("[data-actor]")) {
      const liked = favoriteActors.has(button.dataset.actor);
      button.setAttribute("aria-pressed", String(liked));
      if (button.classList.contains("person-like"))
        button.innerHTML = icon("heart") + (liked ? "Liked" : "Like actor");
    }
  }
  contentPane.addEventListener("click", event => {
    const btn = event.target.closest("button");
    if (!btn) return;
    const {actor,profile,filmId} = btn.dataset;
    if (actor) {
      if (favoriteActors.has(actor)) favoriteActors.delete(actor);
      else {favoriteActors.add(actor);if(!prefs.saver)actorIds(actor);}
      write("favorite-actors", [...favoriteActors]);
      storeActors();
      syncHearts();
      if ($("#liked-grid")) drawLikes();
    } else if (profile) {
      showPerson(profile);
    } else if (filmId) {
      pushPage();
      openDetails(-Number(filmId));
    }
  });
  contentPane.addEventListener("error", event => {
    if (event.target.matches(".people img")) event.target.remove();
  },true);

  function drawLikes() {
    const grid = $("#liked-grid");
    if (!grid) return;
    grid.innerHTML = [...favoriteActors].reverse().map(key => castTile(actors.get(key) ||
      {id:key,name:/^\d+$/.test(key) ? "Actor #" + key : key})).join("") ||
      '<p class="people-empty">Tap the heart on a cast portrait to keep your favorite actors here.</p>';
  }
  let selectedList=0;
  function currentPicture() {
    return account?.pending?.photo ?? account?.base.photo ?? "";
  }
  function drawCollection() {
    if($("#profile-tabs")) profileExtras();
    const avatar=$("#pf-avatar");
    if(avatar && account) {
      const photo=currentPicture();
      const existing=avatar.querySelector("img");
      if(existing?.getAttribute("src")!==photo) {
        existing?.remove();
        if(photo) avatar.prepend(photoElement(photo));
      }
    }
    const box=$("#profile-results");
    if(!box) return;
    $$("#profile-tabs button").forEach((el,i)=>el.setAttribute("aria-pressed",String(i===selectedList)));
    const tools = $("#profile-tools");
    tools.hidden = selectedList === 2;
    if(selectedList===2) {
      box.innerHTML='<div id="liked-grid"></div>';
      loadActors();
      return;
    }
    const key = selectedList ? "watched" : "watchlist";
    const all = selectedList ? [...watchedRecords.values()] : [...savedMovies].map(id=>bank.get(id)).filter(Boolean);
    const items = filterCollection(key, all, tools, () => {
      drawCollection();
      if (view === key) {
        grid.scrollTop = 0;
        render();
      }
    });
    box.innerHTML = items.length ? '<div class="profile-films">'+items.map(m=>
      '<button data-library="'+Number(m.id)+'"><img loading="lazy" alt="" src="'+escapeHTML(m.poster)+'"><b>'+escapeHTML(m.title)+'</b><small>'+escapeHTML(m.year)+personalLabel(m)+'</small></button>').join("")+'</div>' :
      tools.message ? '<div class="pf-empty">'+tools.message+'</div>' :
      '<div class="pf-empty">'+(selectedList?eyeIcon:icon("heart"))+'<b>'+(selectedList?"No watched films yet":"Your watchlist is empty")+'</b><span>'+
      (selectedList?"Mark a film as watched to find it here.":"Tap the heart on a film to save it here.")+'</span></div>';
    box.querySelectorAll("[data-library]").forEach(b=>b.onclick=()=>{pushPage();openDetails(Number(b.dataset.library));});
  }
  function showProfile() {
    const name=account && (journal.display||account.base.name);
    const bg=[...filmExtras.values()].reverse().find(x=>x.backdrop)?.backdrop;
    const cover=bg?IMAGE+bg:bank.get(Number(currentCard?.dataset.id || displayedState?.anchor))?.poster;
    contentPane.innerHTML='<section class="people frame-profile">'+
      '<div class="pf-cover"></div><div class="pf-head"><div><button id="pf-name">'+escapeHTML(name||"Sign in")+'</button>'+
      (account?'<button id="sync-status">'+escapeHTML(statusText)+'</button>':'<button id="pf-create">Create account</button>')+
      '</div><button id="pf-avatar" aria-label="'+(account?"Change profile picture":"Create account")+'">'+
      (name?escapeHTML([...name][0].toUpperCase()):peopleNav.querySelector("svg").outerHTML)+'<span><svg viewBox="0 0 16 16" aria-hidden="true">'+
        (account?'<path d="M2 5h3l1.5-2h3L11 5h3v8H2Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="8" cy="8.7" r="2.3" fill="none" stroke="currentColor" stroke-width="1.4"/>':'<path d="M8 2v12M2 8h12" stroke="currentColor" stroke-width="2.6"/>')+'</svg></span></button></div>'+
      '<div id="profile-tabs" role="group" aria-label="Collections">'+
      [icon("heart"),eyeIcon,peopleNav.querySelector("svg").outerHTML].map((svg,i)=>'<button>'+svg+["Watchlist","Watched","Favorite actors"][i]+'</button>').join("")+
      '</div><div id="profile-tools" class="collection-tools" hidden></div><div id="profile-results"></div></section>';
    if(cover && cover.startsWith("https://image.tmdb.org/")) $(".pf-cover").style.backgroundImage='url("'+cover+'")';
    $("#pf-name").onclick=()=>accountPage(false);
    $("#pf-avatar").onclick=()=>account ? editPicture() : accountPage(true);
    if(!account) $("#pf-create").onclick=()=>accountPage(true);
    else $("#sync-status").onclick=syncAccount;
    $$("#profile-tabs button").forEach((el,i)=>el.onclick=()=>{selectedList=i;drawCollection();});
    drawCollection();
  }
  function photoElement(src) {
    const photo=new Image();
    photo.alt="";
    photo.src=src;
    return photo;
  }
  async function thumbnail(file,banner=false) {
    if(!file) return "";
    if(file.size>12000000) throw Error("Choose a picture under 12 MB.");
    const url=URL.createObjectURL(file);
    try {
      const photo=photoElement(url);
      await photo.decode();
      const canvas=document.createElement("canvas");
      if(banner){
        canvas.width=840;canvas.height=320;
        const scale=Math.max(840/photo.naturalWidth,320/photo.naturalHeight);
        const w=photo.naturalWidth*scale,h=photo.naturalHeight*scale;
        canvas.getContext("2d").drawImage(photo,(840-w)/2,(320-h)/2,w,h);
        return canvas.toDataURL("image/jpeg",.76);
      }
      canvas.width=canvas.height=224;
      const w=photo.naturalWidth,h=photo.naturalHeight,s=Math.min(w,h);
      canvas.getContext("2d").drawImage(photo,(w-s)/2,(h-s)/2,s,s,0,0,224,224);
      return canvas.toDataURL("image/jpeg",.82);
    } finally {URL.revokeObjectURL(url);}
  }
  peopleNav.onclick=async()=>{
    await restoredLogin;
    pushPage();
    selectedList=0;
    showProfile();
    syncAccount();
  };
  function editPicture() {
    const user=account;
    const original=currentPicture();
    const form=document.createElement("form");
    form.className="pf-form pf-editor";
    form.innerHTML='<button type="button" class="pf-return back-pill">'+icon("arrow")+'Back</button><h2>Profile picture</h2>'+
      '<label class="pf-picker"><input id="pf-photo" type="file" accept="image/*"><span class="pf-preview"></span><span>Choose a photo</span></label>'+
      '<p role="status"></p><button class="primary" type="submit" disabled>Save picture</button>'+
      '<button type="button" class="pf-cancel">Cancel</button>';
    contentPane.replaceChildren(form);
    contentPane.scrollTop=0;
    const picker=form.querySelector("input"), preview=form.querySelector(".pf-preview");
    const save=form.querySelector(".primary"), message=form.querySelector("p");
    const close=()=>{showProfile();$("#pf-avatar").focus();};
    form.querySelector(".pf-return").onclick=close;
    form.querySelector(".pf-cancel").onclick=close;
    let photo=original;
    if(photo) preview.append(photoElement(photo));
    else preview.innerHTML=peopleNav.querySelector("svg").outerHTML;
    picker.onchange=async()=>{
      const file=picker.files[0];
      if(!file) return;
      save.disabled=true;
      message.textContent="Preparing preview…";
      try {
        const next=await thumbnail(file);
        if(file!==picker.files[0]) return;
        photo=next;
        preview.replaceChildren(photoElement(photo));
        message.textContent="";
        save.disabled=photo===original;
      } catch {
        if(file!==picker.files[0]) return;
        picker.value="";
        message.textContent="Choose a valid photo under 12 MB.";
        save.disabled=photo===original;
      }
    };
    form.onsubmit=async event=>{
      event.preventDefault();
      if(save.disabled || user!==account || !photo) return;
      save.disabled=picker.disabled=true;
      queueChanges(photo);
      await writes;
      if(form.isConnected && filmDialog.open) close();
    };
  }
  function accountPage(create, migrate=false) {
    const signed=!!account;
    const legacy=signed && typeof account.code==="string";
    const form=document.createElement("form");
    form.className="pf-form";
    const title=signed&&!migrate?"Your account":migrate?"Set a password":create?"Create account":"Sign in";
    form.innerHTML='<button type="button" class="pf-return back-pill">'+icon("arrow")+'Back</button><h2>'+title+'</h2>'+
      (signed&&!migrate?'<p>'+escapeHTML(account.base.name)+'</p><button type="button" id="pf-edit">Change profile picture</button><br>'+
        (legacy?'<button id="pf-upgrade" class="primary" type="button">Copy lists to a password account</button>':'')+
        '<button type="button" id="pf-out">Sign out</button>':
        '<label>Username<input id="pf-input" name="username" required maxlength="28" autocapitalize="none" spellcheck="false" autocorrect="off" autocomplete="username" placeholder="Username"></label>'+
        '<label>Password<input id="pf-password" minlength="9" name="password" type="password" required maxlength="256" autocomplete="'+(create?"new-password":"current-password")+'" placeholder="'+(create?"At least 9 characters":"Password")+'"></label>'+
        (create?'<p>Use 3–28 letters, numbers, dots, underscores or hyphens for your username. Save your password in a password manager. Set up a recovery file in Settings after signing in.</p>'+
          (migrate?'<p>Your current lists and picture will be copied. The old account stays separate.</p>':
          '<label class="pf-picker"><input id="pf-photo" type="file" accept="image/*"><span class="pf-preview">'+peopleNav.querySelector("svg").outerHTML+'</span><span>Profile picture<small>Optional</small></span></label>'+
          '<label><input id="pf-import" type="checkbox"> Copy guest lists into my account</label>'+
          '<details><summary>Import an older Frame account</summary><label>Old sign-in code<input id="pf-old" type="password" autocomplete="off"></label><p>This copies your old lists and photo instead of guest data.</p></details>'):"")+
        '<button class="primary">'+title+'</button>'+
        (migrate?"":'<button type="button" id="pf-switch">'+(create?"Already have an account? Sign in":"Create account")+'</button>'))+
      '<p role="status"></p>';
    contentPane.replaceChildren(form);
    contentPane.scrollTop=0;
    const msg=form.querySelector("[role=status]");
    $(".pf-return").onclick=showProfile;
    if(signed&&!migrate) {
      $("#pf-edit").onclick=editPicture;
      if(legacy) $("#pf-upgrade").onclick=()=>accountPage(true,true);
      $("#pf-out").onclick=async()=>{
        if(account.pending) await syncAccount();
        if(account.pending) {msg.textContent="Your changes haven’t synced. Try again when online.";return;}
        if(!confirm(legacy?"You’ll need your old code to import this account later. Sign out?":"Sign out of Frame?")) return;
        try {
          await forgetLogin();
          location.reload();
        } catch {msg.textContent="Couldn’t remove the saved sign-in. Please try again.";}
      };
      return;
    }
    if(!create) recoveryButton(form);
    const picker=form.querySelector("#pf-photo");
    let picture="";
    if(picker) picker.onchange=async()=>{
      const file=picker.files[0];
      const preview=form.querySelector(".pf-preview");
      const note=form.querySelector(".pf-picker small");
      picture="";
      msg.textContent="";
      preview.innerHTML=peopleNav.querySelector("svg").outerHTML;
      note.textContent=file?"Loading…":"Optional";
      if(!file) return;
      try {
        const src=await thumbnail(file);
        if(file!==picker.files[0]) return;
        picture=src;
        preview.replaceChildren(photoElement(src));
        note.textContent="Tap to change";
      } catch {
        if(file!==picker.files[0]) return;
        picker.value="";
        note.textContent="Optional";
        msg.textContent="Choose a valid picture under 12 MB.";
      }
    };
    if(migrate) $("#pf-input").value=account.base.name;
    else $("#pf-switch").onclick=()=>accountPage(!create);
    form.onsubmit=async e=>{
      e.preventDefault();
      const value=$("#pf-input").value.trim();
      const password=$("#pf-password").value;
      const oldCode=$("#pf-old")?.value.trim();
      const includeGuest=$("#pf-import")?.checked;
      if(picker?.files.length && !picture) {msg.textContent="Please wait for the picture to load.";return;}
      if(!ready) {msg.textContent="Wait for the film catalog to finish loading.";return;}
      form.querySelectorAll("button,input").forEach(el=>el.disabled=true);
      msg.textContent=create?"Creating account…":"Signing in…";
      try {
        const code=await credentials(value,password,create);
        let user;
        if(create) {
          let base;
          if(migrate) base={...account.pending||account.base,name:value};
          else if(oldCode) base={...(await exchange(oldCode)).base,name:value};
          else {
            base=includeGuest?collection(value):{name:value,saved:[],watched:[],actors:[]};
            base.photo=picture;
          }
          const revision=await exchange(code,0,base);
          if(!revision) throw Error("That username is already taken. Try another one.");
          user={code,base,revision};
        } else user=await exchange(code);
        if(!form.isConnected || !filmDialog.open) return;
        form.reset();
        await enterAccount(user);
        if(form.isConnected && filmDialog.open) showProfile();
      } catch(err) {
        msg.textContent=err.message;
        form.querySelectorAll("button,input").forEach(el=>el.disabled=false);
      }
    };
  }
  async function loadActors() {
    drawLikes();
    const missing = [...favoriteActors].filter(k=>/^\d+$/.test(k) && !actors.get(k)?.name);
    for(let i=0;i<missing.length && $("#liked-grid");i+=30) {
      try {
        const rows = await wikiQuery('VALUES ?id { ' + missing.slice(i,i+30).map(k=>'"'+k+'"').join(" ") +
          ' } ?actor wdt:P4985 ?id; rdfs:label ?name. FILTER(lang(?name)="en") OPTIONAL { ?actor wdt:P18 ?photo }');
        for (const r of rows) {
          if (!actors.has(r.id)) actors.set(r.id,{id:r.id,name:r.name,photo:r.photo});
        }
        storeActors();
        drawLikes();
      } catch { break; }
    }
  };

  // Match by TMDB identifier rather than guessing between actors with the same name.
  async function wikiQuery(pattern) {
    const query = "SELECT DISTINCT * WHERE { " + pattern + " }";
    const url = "https://query.wikidata.org/sparql?" + new URLSearchParams({query,format:"json"});
    const res = await fetch(url,{signal:AbortSignal.timeout(12000)});
    if (!res.ok) throw Error("Profile unavailable");
    return (await res.json()).results.bindings.map(row => Object.fromEntries(
      Object.entries(row).map(([k,v])=>[k,v.value])));
  }
  function commons(photo) {
    return photo?.includes("/Special:FilePath/") ?
      "https://commons.wikimedia.org/wiki/Special:FilePath/" + photo.split("/Special:FilePath/").pop() + "?width=320" : "";
  }
  async function personData(key) {
    if (!/^\d+$/.test(key)) return {};
    if (personCache.has(key)) return personCache.get(key);
    const rows = await wikiQuery(`?person wdt:P4985 "${key}".
      OPTIONAL { ?person rdfs:label ?name. FILTER(lang(?name)="en") }
      OPTIONAL { ?person wdt:P569 ?born }
      OPTIONAL { ?person wdt:P570 ?died }
      OPTIONAL { ?person wdt:P19/rdfs:label ?place. FILTER(lang(?place)="en") }
      OPTIONAL { ?page schema:about ?person; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?title }
      OPTIONAL { ?person wdt:P18 ?photo }`);
    const data = rows[0] || {};
    if (data.name) personCache.set(key,data);
    return data;
  }
  async function creditsFor(key) {
    if (!/^\d+$/.test(key)) return [];
    const rows = await wikiQuery(`?person wdt:P4985 "${key}".
      ?work wdt:P161 ?person; wdt:P4947 ?id; rdfs:label ?name.
      FILTER(lang(?name)="en") OPTIONAL { ?work wikibase:sitelinks ?rank }`);
    return rows.filter(r=>/^\d+$/.test(r.id)).sort((a,b)=>(+b.rank||0)-(+a.rank||0));
  }
  async function biography(title) {
    const url = "https://en.wikipedia.org/w/api.php?" + new URLSearchParams({
      origin:"*",format:"json",action:"query",prop:"extracts",explaintext:"1",
      exintro:"1",redirects:"1",titles:title
    });
    const data = await (await fetch(url,{signal:AbortSignal.timeout(9000)})).json();
    return Object.values(data.query.pages)[0].extract || "";
  }
  function personDate(date) {
    return date ? new Date(date).toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric",timeZone:"UTC"}) : "";
  }
  function portrait(p) {
    return p.profile_path ? "https://image.tmdb.org/t/p/w342"+p.profile_path : commons(p.photo);
  }
  function movieFromCredit(movie,role,extras) {
    return {id:movie.tmdbId,name:movie.title,poster:movie.poster,year:movie.year,role,art:extras?.backdrop};
  }
  function localFilms(key) {
    const list = [];
    for (const [id,extras] of filmExtras) {
      const actor = extras.cast.find(p=>actorKey(p)===key);
      if (actor && bank.has(id)) list.push(movieFromCredit(bank.get(id),actor.character,extras));
    }
    if (actors.get(key)?.film) list.push(actors.get(key).film);
    return list;
  }
  function showPerson(key) {
    pushPage();
    const p = actors.get(key) || {id:key,name:/^\d+$/.test(key) ? "Actor #"+key : key};
    const root = document.createElement("section");
    root.className="people";
    contentPane.append(root);
    const find = sel=>root.querySelector(sel);
    const films = new Map(localFilms(key).filter(f=>f.id).map(f=>[String(f.id),f]));
    root.innerHTML = `
      <div class="person-inner">
        <div class="person-label">Actor</div>
        <h2>${escapeHTML(p.name)}</h2>
        <div class="person-hero" hidden></div>
        <div class="person-intro">
          <div class="person-portrait"></div>
          <div class="person-info">
            <div class="person-facts"></div>
            <div class="person-bio">Loading profile…</div>
            <button class="person-like" data-actor="${escapeHTML(key)}"></button>
          </div>
        </div>
        <div class="cast-heading"><h3>Filmography</h3><button class="see-films" hidden>See All</button></div>
        <div class="person-label film-label">Known for</div>
        <div class="cast-strip person-films"></div>
        <p class="person-status">Loading credits…</p>
        <div class="film-links">${/^\d+$/.test(key) ? '<a target="_blank" rel="noopener" href="https://www.themoviedb.org/person/'+key+'">TMDB profile</a>' : ""}
          <a target="_blank" rel="noopener" href="https://www.imdb.com/find/?s=nm&q=${encodeURIComponent(p.name)}">IMDb</a>
        </div>
      </div>`;
    syncHearts();
    function showPortrait() {
      const url = portrait(p);
      find(".person-portrait").innerHTML = url ? '<img alt="" src="'+escapeHTML(url)+'">' : icon("feed");
    }
    showPortrait();
    const bio = find(".person-bio");
    const status = find(".person-status");
    const strip = find(".person-films");
    const see = find(".see-films");
    let expanded = false;
    const queue = [];
    let busy = 0;
    function populate() {
      while (queue.length && busy < 2 && root.isConnected) {
        const {f,btn} = queue.shift();
        if (!btn.isConnected || f.poster) continue;
        busy++;
        fullMovie(bank.get(-Number(f.id)) || {tmdbId:Number(f.id)}).then(movie=>{
          const more = filmExtras.get(movie.id);
          const actor = more?.cast.find(a=>actorKey(a)===key);
          Object.assign(f,movieFromCredit(movie,actor?.character,more));
          if (actor && !p.profile_path) {
            Object.assign(p,{name:actor.name,profile_path:actor.profile_path,film:f});
            noteActor(p,f);
            showPortrait();
            find("h2").textContent=p.name;
          }
          paintFilm(btn,f);
        }).catch(()=>{}).finally(()=>{busy--;populate();});
      }
    }
    const observer = new IntersectionObserver(items=>{
      for (const item of items) {
        if (!item.isIntersecting) continue;
        const btn = item.target;
        observer.unobserve(btn);
        queue.push({btn,f:films.get(btn.dataset.filmId)});
      }
      populate();
    },{rootMargin:"80px"});
    root.resume = populate;
    root.dispose = ()=>observer.disconnect();
    function paintFilm(btn,f) {
      btn.innerHTML = '<div class="credit-art">' + (f.poster ? '<img alt="" src="'+escapeHTML(f.poster)+'">' : icon("feed")) +
        '</div><b>'+escapeHTML(f.name)+'</b><span>'+escapeHTML([f.role,f.year].filter(Boolean).join(" · "))+'</span>';
      const hero=find(".person-hero");
      if (f.art && hero.hidden) {
        hero.hidden=false;
        hero.innerHTML='<img alt="" src="https://image.tmdb.org/t/p/w1280'+escapeHTML(f.art)+'"><span>'+
          escapeHTML([f.name,f.year].filter(Boolean).join(" · "))+'</span>';
      }
    }
    function drawFilms() {
      observer.disconnect();
      queue.length=0;
      strip.replaceChildren();
      see.hidden = films.size <= 4;
      see.textContent = expanded ? "Show Less" : "See All";
      see.setAttribute("aria-expanded",String(expanded));
      root.classList.toggle("expanded",expanded);
      find(".film-label").textContent = expanded ? "Movies · "+films.size : "Known for";
      for (const f of [...films.values()].slice(0,expanded ? films.size : 12)) {
        const btn=document.createElement("button");
        btn.className="cast-tile";
        btn.dataset.filmId=String(f.id);
        paintFilm(btn,f);
        strip.append(btn);
        if (!f.poster) observer.observe(btn);
      }
    }
    see.onclick=()=>{ expanded=!expanded;drawFilms(); };
    drawFilms();
    creditsFor(key).then(rows=>{
      for (const f of rows) if (!films.has(f.id)) films.set(f.id,f);
      drawFilms();
      status.textContent=rows.length ? "Film credits from Wikidata and TMDB" : "Only films found in Frame are shown.";
    }).catch(()=>{status.textContent="Additional credits unavailable. Try the profile links below.";});
    personData(key).catch(()=>({})).then(async data=>{
      if (data.name && !p.name?.startsWith("Actor #")) data.name=p.name;
      if (data.name) {
        p.name=data.name;
        p.photo=data.photo;
        actors.set(key,p);
        if (favoriteActors.has(key)) storeActors();
        find("h2").textContent=p.name;
        showPortrait();
      }
      find(".person-facts").textContent = [data.born && "Born "+personDate(data.born),data.place,
        data.died && "Died "+personDate(data.died)].filter(Boolean).join(" · ");
      const title = data.title || p.name;
      let text="";
      try {
        if (!title.startsWith("Actor #")) text = await biography(title);
        if (!data.title && !/\b(actor|actress|performer|filmmaker|singer)\b/i.test(text.slice(0,450))) text="";
      } catch {}
      bio.textContent="";
      if (text) {
        const paragraph=document.createElement("p");
        paragraph.textContent=text;
        bio.append(paragraph);
        if (text.length>180) {
          const toggle=document.createElement("button");
          toggle.textContent="Read more";
          toggle.onclick=()=>{toggle.textContent=paragraph.classList.toggle("long") ? "Show less" : "Read more";};
          bio.append(toggle);
        } else paragraph.className="long";
        const source=document.createElement("a");
        source.href="https://en.wikipedia.org/wiki/"+encodeURIComponent(title);
        source.target="_blank";source.rel="noopener";
        source.textContent="Wikipedia";
        bio.append(source);
      } else bio.textContent = p.film?.role ? [p.film.role,p.film.name].join(" · ") : "Biography unavailable.";
    });
  }

  function rememberCredits(data) {
    const {cast = [], crew = []} = data.credits || {};
    filmExtras.set(-Number(data.id), {
      cast, crew, backdrop: data.backdrop_path,
      writers: [...new Set(crew.filter(p => p.department === "Writing" ||
        ["Screenplay","Writer","Story"].includes(p.job)).map(p => p.name))]
    });
    if (filmExtras.size > 24) filmExtras.delete(filmExtras.keys().next().value);
  }

  function castTile(person) {
    const name = escapeHTML(person.name);
    const initials = escapeHTML(person.name.split(/\s+/).slice(0,2).map(s => s[0]).join(""));
    const photo = person.profile_path ? '<img loading="lazy" decoding="async" alt="" src="https://image.tmdb.org/t/p/w185' +
      escapeHTML(person.profile_path) + '">' : commons(person.photo) ?
        '<img loading="lazy" alt="" src="' + escapeHTML(commons(person.photo)) + '">' : "";
    const key = String(person.id || person.name);
    return `<article class="cast-tile">
      <div class="cast-photo"><span aria-hidden="true">${initials}</span>${photo}
        <button data-actor="${escapeHTML(key)}" aria-label="Favorite ${name}"
          aria-pressed="${favoriteActors.has(key)}">${icon("heart")}</button>
      </div>
      <b>${name}</b><span>${escapeHTML(person.character || "")}</span>
      <button class="open-person" aria-label="View ${name}" data-profile="${escapeHTML(key)}"></button>
    </article>`;
  }

  function showCast(movie, extras) {
    const section = $("#film-cast");
    const cast = extras.cast?.length ? extras.cast : movie.cast.map(name => ({name}));
    const crew = extras.crew || [];
    const writers = extras.writers || [];
    const canExpand = cast.length > 4 || crew.length > 0;
    section.innerHTML = `
      <div class="cast-heading"><h3>All Cast</h3>
        ${canExpand ? '<button data-expand aria-expanded="false">See All</button>' : ""}
      </div>
      ${cast.length ? '<h4>Top Cast</h4><div class="cast-strip" tabindex="0" aria-label="Cast"></div>' :
        '<p>Cast information is unavailable.</p>'}
      <div class="film-credit"><strong>Director:</strong> ${escapeHTML(movie.director || "Unavailable")}</div>
      ${writers.length ? '<div class="film-credit"><strong>Writers:</strong> ' +
        escapeHTML(writers.join(", ")) + '</div>' : ""}
      ${canExpand ? '<button class="crew-toggle" data-expand aria-expanded="false"></button>' : ""}
      <div class="crew-list"></div>`;
    for (const p of cast) noteActor(p,movieFromCredit(movie,p.character,extras));
    const strip = section.querySelector(".cast-strip");
    section.addEventListener("error", event => {
      if (event.target.matches(".cast-photo img")) event.target.remove();
    }, true);
    function expand(all) {
      section.classList.toggle("expanded", all);
      if (strip) {
        strip.innerHTML = (all ? cast : cast.slice(0,12)).map(castTile).join("");
        strip.scrollLeft = 0;
        section.querySelector("h4").textContent = all ? "Cast" : "Top Cast";
      }
      section.querySelectorAll("[data-expand]").forEach(b => {
        b.setAttribute("aria-expanded", String(all));
        b.textContent = b.classList.contains("crew-toggle")
          ? (all ? "Show less" : (crew.length ? "All cast & crew" : "All cast")) : all ? "Show Less" : "See All";
      });
      section.querySelector(".crew-list").innerHTML = all && crew.length
        ? "<h4>Crew</h4>" + crew.map(p => '<div class="film-credit"><strong>' +
          escapeHTML(p.name) + '</strong> · ' + escapeHTML(p.job) + '</div>').join("") : "";
    }
    expand(false);
    section.onclick = event => {
      if (event.target.closest("[data-expand]")) {
        expand(!section.classList.contains("expanded"));
        section.scrollIntoView({block:"start"});
      }
    };
  }

  function showFilm(movie, imdbURL) {
    const extras = filmExtras.get(movie.id) || {};
    const content = $("#details-content");
    const art = extras.backdrop ? "https://image.tmdb.org/t/p/w1280" + extras.backdrop : movie.poster;
    content.innerHTML = `
      <div class="film-hero">
        <img class="film-art" alt="" src="${escapeHTML(art)}">
        <div class="film-intro">
          <img class="film-cover" alt="" ${posterAttributes(movie)}>
          <div>
            <div class="film-genre">${escapeHTML(movie.genres.slice(0,3).join(" / "))}</div>
            <h2>${escapeHTML(movie.title)}</h2>
            ${movieMetadata(movie)}
          </div>
        </div>
      </div>
      <div class="film-body">
        <div class="film-actions">
          <button id="film-play" hidden aria-expanded="false"></button>
          <button id="details-save"></button>
          ${watchedButton(movie,true)}
          <button data-share="${movie.id}">${icon("share")} Share</button>
        </div>
        <div class="detail-trailer" hidden></div>
        ${movie.overview ? '<p class="film-story">' + escapeHTML(movie.overview) + '</p>' : ""}
        <section id="film-cast"></section>
        <footer class="film-footer">
          ${movie.releaseDate ? '<p>' + escapeHTML(releaseLabel(movie)) + '</p>' : ""}
          <div class="film-links">
            <a href="${escapeHTML(imdbURL)}" target="_blank" rel="noopener noreferrer">IMDb</a>
            <a href="https://letterboxd.com/search/films/${encodeURIComponent(movie.title)}/" target="_blank" rel="noopener noreferrer">Letterboxd</a>
            ${movie.tmdbId ? '<a href="https://www.themoviedb.org/movie/' + Number(movie.tmdbId) +
              '" target="_blank" rel="noopener noreferrer">TMDB</a>' : ""}
          </div>
        </footer>
      </div>`;
    content.scrollTop = 0;
    const save = $("#details-save");
    function updateSave() {
      const saved = savedMovies.has(movie.id);
      save.setAttribute("aria-pressed", String(saved));
      save.innerHTML = icon("heart") + (saved ? "Saved" : "Save");
    }
    updateSave();
    save.onclick = () => { saveMovie(movie.id); updateSave(); };
    loadRating(movie);
    showCast(movie, extras);
    filmExtrasUI(movie);
    const hero=$(".film-hero");
    if(!prefs.saver && movie.poster?.startsWith("https://image.tmdb.org/")){
      const sample=new Image();
      sample.crossOrigin="anonymous";
      sample.onload=()=>{
        if(!hero.isConnected)return;
        try{
          const c=document.createElement("canvas").getContext("2d");
          c.drawImage(sample,0,0,1,1);
          const [r,g,b]=c.getImageData(0,0,1,1).data;
          hero.style.setProperty("--art-tone","rgb("+[r,g,b].join(",")+")");
        }catch{}
      };
      sample.src=movie.poster.replace(/\/w\d+\//,"/w92/");
    }
    showDetailTrailer(movie, $(".detail-trailer"));
  }

  openDetails = async function (id) {
    stopTrailer();
    $("#details-dialog").classList.add("film-page");
    $("#details-content").scrollTop = 0;
    const version = ++detailsVersion;
    let movie = bank.get(id);

    $("#details-content").innerHTML =
      '<div class="details-body"><div class="shimmer" role="status" aria-label="Loading movie details"></div></div>';

    if (!$("#details-dialog").open) $("#details-dialog").showModal();

    try {
      if (!movie && id < 0) {
        movie = await fullMovie({tmdbId:-id});
      } else if (movie) {
        if (movie.loaded && movie.tmdbId && !filmExtras.has(id)) {
          try { movie = await fullMovie({tmdbId:movie.tmdbId}); }
          catch { /* Saved details still work offline. */ }
        } else movie = await fullMovie(movie);
      }

      if (!movie) throw new Error("This movie is not available.");

      if (version !== detailsVersion || !$("#details-dialog").open) return;

      const imdbURL = movie.imdbId
        ? "https://www.imdb.com/title/" + movie.imdbId + "/"
        : "https://www.imdb.com/find/?q=" + encodeURIComponent(movie.title);

      showFilm(movie, imdbURL);
    } catch (error) {
      if (version !== detailsVersion) return;

      $("#details-content").innerHTML = `
        <div class="details-body">
          <p>${escapeHTML(error.message)}</p>
          <button class="primary" data-details="${id}">Retry</button>
        </div>
      `;
    }
  };

  $("#about-button").onclick = () => {
    $("#details-dialog").classList.remove("film-page");
    ++detailsVersion;

    $("#details-content").innerHTML = `
      <h2>Frame</h2>
      <div class="details-body">
        <p>Discover movies from TMDB with a feed influenced by your watchlist.</p>
        <p>Fresh feeds exclude saved movies and films already viewed
          on this browser. Returning to a feed keeps your place.</p>
        <p>IMDb ratings via <a href="https://www.omdbapi.com/" target="_blank" rel="noopener noreferrer">OMDb</a> (CC BY-NC 4.0) appear as films are opened or viewed. The minimum rating filter uses IMDb. A dash means the IMDb score is pending or unavailable. TMDB supplies the discovery ranking. Older saved titles may show historical IMDb scores.</p>
        <p>Guest lists and viewing history stay on this device. Signed-in accounts also sync collections, private reviews and profile preferences. Recent titles, searches, playback preferences and viewing signals stay on this device. Clear recent activity under Profile → History.</p>
        <p><a href="https://www.themoviedb.org" target="_blank"
          rel="noopener noreferrer">Movie data and images: TMDB</a></p>
        <p>This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
      </div>
    `;

    if (!$("#details-dialog").open) $("#details-dialog").showModal();
  };

  // Make credits reachable on mobile, where the desktop About button is hidden.
  const creditsButton = document.createElement("button");
  creditsButton.type = "button";
  creditsButton.textContent = "About Frame · Movie data by TMDB";
  creditsButton.className = "live-credit";
  creditsButton.onclick = () => $("#about-button").click();
  $("#filter-options").appendChild(creditsButton);

  document.addEventListener("click", event => {
    const watched = event.target.closest("[data-watched]");
    if (watched) toggleWatched(Number(watched.dataset.watched));
    if (event.target.closest("[data-live-retry]")) start();
    if (event.target.closest("[data-live-more]") && activeState) {
      loadMore(activeState);
    }
  });

  function onScroll() {
    if (!activeState) return;
    fitFeed();
    rememberPosition();

    const target = view === "feed" ? feed : grid;

    if (
      !activeState.error &&
      activeState.items.length &&
      target.scrollHeight - target.scrollTop - target.clientHeight <
        target.clientHeight * 2
    ) {
      loadMore(activeState);
    }

    scheduleSeen();
  }

  feed.addEventListener("scroll", onScroll, { passive: true });
  grid.addEventListener("scroll", onScroll, { passive: true });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clearTimeout(seenTimer);
    else { scheduleSeen(); drainTiles(); }
  });

  // The input listener resolves the current renderer when typing.
  const immediateRender = render;

  render = function () {
    if (view === "explore" && document.activeElement === search) {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(immediateRender, 350);
    } else {
      clearTimeout(searchTimer);
      immediateRender();
    }
  };

  // Keep the existing card (and its live iframe) across changes in feed height.
  let lastFeedHeight = feed.clientHeight;
  function fitFeed() {
    const height = feed.clientHeight;
    if (!height || height === lastFeedHeight || view !== "feed") return;
    lastFeedHeight = height;
    if (!activeState || displayedState !== activeState) return;
    const card = feed.children[activeState.visibleIndex ?? 0];
    if (!card?.matches(".movie")) return;
    cancelAlignment();
    feed.scrollTo({top:card.offsetTop, behavior:"instant"});
    scheduleSeen();
    syncTrailer();
  }
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(fitFeed).observe(feed);
  window.addEventListener("resize", fitFeed);

  /*
   * House navigation icon.
   */
  const homeButton = document.querySelector(
    '.nav-button[data-view="feed"]'
  );

  if (homeButton) {
    const iconContainer = homeButton.querySelector("[data-icon]");

    if (iconContainer) {
      iconContainer.innerHTML = `
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m3 10 9-7 9 7"/>
          <path d="M5 9v11h5v-6h4v6h5V9"/>
        </svg>
      `;
    }

    const label = homeButton.querySelector(".nav-text");
    if (label) label.textContent = "Home";

    homeButton.setAttribute("aria-label", "Home");
    homeButton.title = "Home — tap again for a fresh mix";
  }

  /*
   * From another screen: Home returns to the existing feed.
   * Already on Home: Home starts a fresh mix.
   * Watchlist and viewing history are preserved.
   */
  document.addEventListener("click", event => {
    const button = event.target.closest(
      '.nav-button[data-view="feed"]'
    );

    if (!button || view !== "feed" || !ready) return;

    event.preventDefault();
    event.stopImmediatePropagation();

    clearTimeout(seenTimer);


    document.getElementById("restart-button").click();
  }, true);

  document.addEventListener("keydown", e => {
    if (e.key === "Tab") document.documentElement.classList.add("keyboard-nav");
  }, true);
  document.addEventListener("pointerdown", () => document.documentElement.classList.remove("keyboard-nav"), true);



  // Private journal. Each film and collection has its own merge key.
  let journal=read("journal",{});
  const sortBy=read("sort",{});
  const prefs=window.framePlayback={auto:true,seconds:5,saver:false,...read("playback",{})};
  const ehtml=escapeHTML;
  function brief({id,title,poster,year,genres,tmdbId,runtime,imdbId}) {
    return {id,title,poster:poster===PLACEHOLDER?"":poster,year,genres,tmdbId,runtime,imdbId};
  }
  function restoreTitles(){
    for(const m of Object.values(journal.titles||{})) if(!bank.has(m.id))
      register({...m,poster:m.poster||PLACEHOLDER,genres:m.genres||[],cast:[],loaded:false});
  }
  function saveJournal(){
    const keep=new Set([...(journal.four||[]),...Object.values(journal.sets||{}).flatMap(x=>x.ids),
      ...Object.keys(journal.notes||{}).map(Number)]);
    journal.titles=Object.fromEntries([...keep].filter(id=>bank.has(id)).map(id=>[id,brief(bank.get(id))]));
    if(account) queueChanges(); else write("journal",journal);
    if($("#profile-tabs")) drawCollection();
    if(view==="watched" && !filmDialog.open) render();
  }
  function personalLabel(m){
    const score=journal.notes?.[m.id]?.score;
    return score ? " · You "+Number(score)+"/10" : "";
  }
  const sheet=document.createElement("dialog");
  sheet.id="studio";
  document.body.append(sheet);
  function panel(title,html,back){
    sheet.innerHTML=`<header><button class="back-pill">${icon("arrow")} Back</button><strong>${ehtml(title)}</strong></header><div class="studio-body">${html}</div>`;
    sheet.setAttribute("aria-label",title);
    sheet.querySelector("header button").onclick=back||(()=>sheet.close());
    sheet.oncancel=back?ev=>{ev.preventDefault();back();}:null;
    window.frameSheetOpen=true;
    if(!sheet.open){resetTrailer();sheet.showModal();}
    return sheet.lastElementChild;
  }
  sheet.addEventListener("close",()=>{
    if(sheet.open) return;
    sheet.replaceChildren();
    window.frameSheetOpen=false;
    syncTrailer();
  });
  function goFilm(id){
    if(sheet.open) sheet.close();
    if(filmDialog.open) pushPage();
    openDetails(id);
  }
  function posters(items){
    return items.map(m=>`<button class="mini" data-film="${Number(m.id)}"><img alt="" loading="lazy" src="${ehtml(smallArt(m.poster||PLACEHOLDER))}"><b>${ehtml(m.title)}</b><small>${ehtml(m.year)}${personalLabel(m)}</small></button>`).join("");
  }
  document.addEventListener("click",ev=>{
    const button=ev.target.closest("[data-film]");
    if(button) goFilm(+button.dataset.film);
  });
  let noticeTimer;
  function watchedNotice(m){
    clearTimeout(noticeTimer);
    const parent=filmDialog.open?filmDialog:document.body;
    let bar=$("#watched-notice");
    const replace=!!bar&&bar.parentElement===parent;
    if(!replace){
      bar?.remove();
      bar=document.createElement("div");
      bar.id="watched-notice";
      bar.innerHTML='<span role="status" aria-atomic="true"></span><button>Rate</button><button>Undo</button>';
      parent.append(bar);
    }
    const label=bar.firstElementChild;
    const reduce=matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start=replace?Number(getComputedStyle(bar).opacity):0;
    bar.getAnimations().forEach(a=>a.cancel());
    label.getAnimations().forEach(a=>a.cancel());
    label.textContent="Watched · "+m.title;
    if(replace&&!reduce){
      label.animate([{opacity:.25,filter:"blur(5px)"},{opacity:1,filter:"blur(0px)"}],
        {duration:185,easing:"ease-out"});
    }
    bar.animate([{opacity:start,offset:0,easing:"ease-out"},{opacity:1,offset:.06},
      {opacity:1,offset:.9,easing:"ease-in-out"},{opacity:0,offset:1}],{duration:3000,fill:"forwards"});
    bar.children[1].onclick=()=>{bar.remove();review(m);};
    bar.lastChild.onclick=()=>{bar.remove();if(isWatched(m)) toggleWatched(m.id);if($("#profile-tabs")) drawCollection();};
    noticeTimer=setTimeout(()=>bar.remove(),3000);
    if($("#profile-tabs")) drawCollection();
  }
  function review(m){
    const note=journal.notes?.[m.id]||{};
    const body=panel("Your review",`<h2>${ehtml(m.title)}</h2><p>Private rating · separate from IMDb</p>
      <div class="numbers">${Array.from({length:10},(_,i)=>`<button aria-pressed="${note.score===i+1}">${i+1}</button>`).join("")}</div>
      <label>Notes<textarea maxlength="1200" placeholder="What stayed with you?">${ehtml(note.text)}</textarea></label>
      <button class="mint">Save review</button><button class="quiet">Clear review</button>`);
    let score=note.score;
    body.querySelectorAll(".numbers button").forEach(btn=>btn.onclick=()=>{
      score=+btn.textContent===score?null:+btn.textContent;
      body.querySelectorAll(".numbers button").forEach(b=>b.setAttribute("aria-pressed",+b.textContent===score));
    });
    function finish(clear){
      const text=body.querySelector("textarea").value.trim();
      journal.notes ||= {};
      if(clear||(!text&&!score)) delete journal.notes[m.id];
      else journal.notes[m.id]={score:score||null,text};
      saveJournal();
      sheet.close();
      if($("#my-review")) $("#my-review").textContent=reviewLabel(m);
    }
    body.querySelector(".mint").onclick=()=>finish(false);
    body.querySelector(".quiet").onclick=()=>finish(true);
  }
  function reviewLabel(m){return journal.notes?.[m.id]?"Edit review"+personalLabel(m):"Rate & review";}
  function orderLibrary(matches,key,tools,refresh){
    const sort=sortBy[key]||"added";
    const choices={added:"Latest added",imdb:"IMDb rating",mine:"My rating",duration:"Shortest first",year:"Release year"};
    const select=document.createElement("select");
    select.setAttribute("aria-label","Sort films");
    select.innerHTML=Object.entries(choices).map(([v,label])=>`<option value="${v}">${label}</option>`).join("");
    select.value=sort;
    select.onchange=()=>{sortBy[key]=select.value;write("sort",sortBy);checkedFilms.clear();refresh();};
    tools.firstElementChild.after(select);
    if(key==="watchlist"){
      const pick=document.createElement("button");
      pick.className="quick-pick";
      pick.textContent="Pick for me";
      pick.onclick=()=>pickFilm(matches);
      select.after(pick);
    }
    if(key==="watchlist") matches.reverse();
    const score=m=>sort==="mine"?journal.notes?.[m.id]?.score:sort==="year"?+m.year:
      sort==="duration"?-(m.runtime||Infinity):sort==="imdb"?displayScore(m).rating:
      key==="watched"?watchedRecords.get(m.id)?.watchedAt:0;
    return matches.sort((a,b)=>(score(b)||0)-(score(a)||0));
  }
  function pickFilm(items){
    const moods={"Any mood":[],"Feel good":["Comedy","Family","Animation"],"On edge":["Thriller","Horror","Mystery"],"Thoughtful":["Drama","Documentary","History"],"Adventure":["Action","Adventure","Fantasy"],"Romantic":["Romance"]};
    const options=list=>list.map(x=>`<option>${ehtml(x)}</option>`).join("");
    const body=panel("Pick for me",`<h2>What fits tonight?</h2><p>From your current watchlist results</p>
      <label>Mood<select>${options(Object.keys(moods))}</select></label>
      <label>Time<select><option value="0">Any length</option>${[90,105,120,150,180].map(n=>`<option value="${n}">Up to ${minutesLabel(n)}</option>`).join("")}</select></label>
      <label>Genre<select>${options(["Any genre",...new Set(items.flatMap(m=>m.genres||[]).sort())])}</select></label>
      <button class="mint">Pick a film</button><div class="reveal" role="status"></div>`);
    const [mood,time,genre]=body.querySelectorAll("select");
    const btn=body.querySelector("button"),result=body.lastChild;
    let last;
    btn.onclick=async()=>{
      btn.disabled=true;
      result.textContent="Choosing…";
      const pool=items.filter(m=>(!genre.selectedIndex||m.genres.includes(genre.value))&&(!mood.selectedIndex||m.genres.some(g=>moods[mood.value].includes(g))));
      const max=+time.value;
      let chosen;
      for(let i=pool.length-1;i>0;i--){
        const j=Math.floor(Math.random()*(i+1));
        [pool[i],pool[j]]=[pool[j],pool[i]];
      }
      for(const m of [...pool.filter(m=>m!==last),...pool.filter(m=>m===last)]){
        if(!body.isConnected) return;
        let film=m;
        if(max&&!m.runtime) try{film=await fullMovie(m);}catch{continue;}
        if(!max||film.runtime>0&&film.runtime<=max){chosen=film;break;}
      }
      result.innerHTML=chosen?posters([chosen]):"No match. Try a wider genre or time range.";
      last=chosen;
      btn.textContent="Pick again";
      btn.disabled=false;
      result.scrollIntoView({block:"nearest"});
    };
  }


  function byId(ids){return (ids||[]).map(id=>bank.get(id)).filter(Boolean);}
  function collections(movie){
    const sets=journal.sets||{};
    const body=panel(movie?"Add to collection":"Collections",`<form class="new-set"><input aria-label="Collection name" placeholder="New collection" required maxlength="45"><button>Create</button></form>
      ${Object.entries(sets).map(([id,s])=>`<button class="set-row" data-set="${ehtml(id)}"><img alt="" src="${ehtml(bank.get(s.ids[0])?.poster||PLACEHOLDER)}"><b>${ehtml(s.name)}</b><span>${movie?(s.ids.includes(movie.id)?"Added":"Add"):s.ids.length+" films"}</span></button>`).join("")||"<p>Name your collection, then choose films from your library.</p>"}`);
    body.querySelector("form").onsubmit=ev=>{
      ev.preventDefault();
      const name=body.querySelector("input").value.trim();
      if(!name)return;
      const id=crypto.randomUUID();
      (journal.sets||={})[id]={name,ids:movie?[movie.id]:[]};
      saveJournal();
      if(movie)collections(movie);else pickSetFilms(id);
    };
    body.querySelectorAll("[data-set]").forEach(b=>b.onclick=()=>{
      const id=b.dataset.set;
      if(!movie) return editSet(id);
      const s=sets[id];
      if(s.ids.includes(movie.id)) s.ids=s.ids.filter(x=>x!==movie.id);
      else s.ids.push(movie.id);
      saveJournal();collections(movie);
    });
  }
  function pickSetFilms(id){
    const s=journal.sets[id];
    chooseTitles(s.ids,null,ids=>{s.ids=ids;saveJournal();editSet(id);},()=>editSet(id));
  }
  function editSet(id){
    const s=journal.sets[id];
    const body=panel(s.name,`<div class="pills"><button>Add films</button><button>Rename</button><button>Delete</button></div>
      <p>The first poster is your cover.</p>
      ${byId(s.ids).map(m=>`<div class="set-row"><button data-film="${m.id}"><img alt="" src="${ehtml(m.poster)}">${ehtml(m.title)}</button><button data-cover="${m.id}">Cover</button><button data-remove="${m.id}">Remove</button></div>`).join("")}`,()=>collections());
    const [add,rename,del]=body.querySelectorAll(".pills button");
    add.onclick=()=>pickSetFilms(id);
    rename.onclick=()=>{const name=prompt("Collection name",s.name)?.trim();if(name){s.name=name.slice(0,45);saveJournal();editSet(id);}};
    del.onclick=()=>{if(confirm("Delete this collection? Your films stay in your library.")){delete journal.sets[id];saveJournal();collections();}};
    body.querySelectorAll("[data-cover],[data-remove]").forEach(b=>b.onclick=()=>{
      const key=Number(b.dataset.cover||b.dataset.remove);
      s.ids=s.ids.filter(x=>x!==key);
      if(b.dataset.cover)s.ids.unshift(key);
      saveJournal();editSet(id);
    });
  }
  function chooseTitles(existing,limit,done,back){
    let ids=[...existing];
    const body=panel(limit?"Favorite four":"Add films",`<input placeholder="Search your library" aria-label="Search your library"><button class="mint"></button><div class="choose"></div>`,back);
    body.classList.add("film-picker");
    const [q,save,box]=body.children;
    body.append(save);
    const all=byId([...new Set([...ids,...savedMovies,...watchedRecords.keys(),...historyList().map(m=>m.id)])]);
    const update=()=>save.textContent="Save · "+ids.length+(limit?" / "+limit:"");
    function draw(){
      const query=q.value.trim().toLowerCase();
      box.innerHTML=all.filter(m=>m.title.toLowerCase().includes(query)).map(m=>`
        <button aria-pressed="${ids.includes(m.id)}" data-choose="${m.id}">
          <span class="choice-art"><img loading="lazy" decoding="async" alt="" src="${ehtml((m.poster||PLACEHOLDER).replace("/w780/","/w342/"))}">
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 10 3.5 3.5L15 7"/></svg></span>
          <b>${ehtml(m.title)}</b><small>${ehtml(m.year)}</small>
        </button>`).join("")||(query?"<p>No matching films.</p>":"<p>Save or open films to add them here.</p>");
      box.scrollTop=0;
    }
    box.onclick=ev=>{
      const b=ev.target.closest("[data-choose]");
      if(!b)return;
      const key=+b.dataset.choose;
      if(ids.includes(key))ids=ids.filter(i=>i!==key);
      else if(limit&&ids.length>=limit)return;
      else ids.push(key);
      b.setAttribute("aria-pressed",ids.includes(key));update();
    };
    q.oninput=draw;save.onclick=()=>done(ids);draw();update();
  }
  function profileExtras(){
    let strip=$("#studio-nav");
    if(!strip){
      strip=document.createElement("section");strip.id="studio-nav";
      $("#profile-tabs").before(strip);
    }
    const banner=journal.banner;
    if(/^data:image\/jpeg;base64,[\w+/=]+$/.test(banner))$(".pf-cover").style.backgroundImage='url("'+banner+'")';
    if(account) $("#pf-name").textContent=journal.display||account.base.name;
    const paths=[
      "M4 20v-7m8 7V4m8 16V9",
      "M3 8h18v13H3zM5 5h14M8 2h8",
      "M3 11a9 9 0 1 1 2.5 7.3M3 5v6h6m3-4v5l3 2"
    ];
    strip.innerHTML=`<button class="profile-settings" aria-label="Settings" title="Settings">${icon("sliders")}</button>
      <div class="profile-links">${["Stats","Collections","History"].map((label,i)=>`
        <button><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[i]}"/></svg>${label}</button>`).join("")}</div>
      ${journal.four?.length?'<div class="four">'+posters(byId(journal.four))+'</div>':""}`;
    strip.querySelector(".profile-settings").onclick=settings;
    strip.querySelectorAll(".profile-links button").forEach((btn,i)=>btn.onclick=[stats,()=>collections(),historyPanel][i]);
  }
  function stats(){
    const films=[...watchedRecords.values()];
    const year=new Date().getFullYear();
    const counts=new Map(),cast=new Map(),ratings=[],months=Array.from({length:12},()=>[]);
    let minutes=0,known=0;
    for(const entry of films){
      const m=bank.get(entry.id)||entry;
      const date=new Date(entry.watchedAt);
      if(date.getFullYear()===year) months[date.getMonth()].push(m);
      if(m.runtime){minutes+=+m.runtime;known++;}
      for(const genre of m.genres||[])counts.set(genre,(counts.get(genre)||0)+1);
      for(const actor of m.cast?.length?m.cast:entry.cast||[])cast.set(actor,(cast.get(actor)||0)+1);
      const score=displayScore(m).rating;
      if(score)ratings.push(score);
    }
    const top=map=>[...map].sort((a,b)=>b[1]-a[1]);
    const actor=top(cast)[0];
    const peak=Math.max(1,...months.map(a=>a.length));
    const metrics=[["Watched",films.length],["In "+year,months.flat().length],["Watch time",minutes?minutesLabel(minutes):"—"],["Avg. IMDb",ratings.length?(ratings.reduce((a,b)=>a+b)/ratings.length).toFixed(1):"—"]];
    const body=panel("Your cinema",`<div class="metrics">${metrics.map(([k,v])=>`<div><small>${k}</small><b>${v}</b></div>`).join("")}</div>
      <p>Based on ${known} known runtimes, ${ratings.length} available IMDb scores and available cast credits.</p>
      <h3>Monthly activity · ${year}</h3><div class="chart">${months.map((a,i)=>`<button aria-label="${new Date(year,i).toLocaleString("en",{month:"long"})}, ${a.length} films"><i style="height:${Math.max(3,80*a.length/peak)}px"></i>${"JFMAMJJASOND"[i]}</button>`).join("")}</div>
      <div id="month"></div><h3>Top genres</h3>${top(counts).slice(0,4).map(([g,n])=>`<div class="genre-meter">${ehtml(g)} · ${n}<i style="width:${100*n/films.length}%"></i></div>`).join("")||"<p>Mark films watched to start your stats.</p>"}
      <h3>Most watched actor</h3><p>${actor?ehtml(actor[0])+" · "+actor[1]:"No cast data yet"}</p><button class="quiet">Refresh missing film data</button>`);
    const buttons=body.querySelectorAll(".chart button");
    buttons.forEach((b,i)=>b.onclick=()=>{
      buttons.forEach(x=>x.setAttribute("aria-pressed",x===b));
      body.querySelector("#month").innerHTML=`<p>${b.getAttribute("aria-label")}</p><div class="rack">${posters(months[i])}</div>`;
    });
    buttons[new Date().getMonth()].click();
    body.lastChild.onclick=async()=>{
      const btn=body.lastChild;
      btn.disabled=true;
      for(const entry of films){
        if(!body.isConnected) return;
        btn.textContent="Checking · "+entry.title;
        try{const m=await fullMovie(bank.get(entry.id)||entry);await loadRating(m);}catch{}
      }
      if(body.isConnected) stats();
    };
  }
  function settings(){
    const body=panel("Settings",`<h3>Profile</h3>
      ${account?`<label>Display name<input maxlength="28" value="${ehtml(journal.display||account.base.name)}"></label><p>Sign in with ${ehtml(account.base.name)}.</p>`:""}
      <label class="upload">Choose banner<input type="file" accept="image/*"></label><button class="quiet" id="clear-art">Use automatic banner</button>
      <button class="quiet" id="pick-four">Choose four favorite films</button>
      <h3>Playback on this device</h3>
      <label class="switch">Autoplay trailers<input type="checkbox" ${prefs.auto?"checked":""}></label>
      <label>Start trailer after<select>${[3,5,8,10,15].map(n=>`<option value="${n}" ${prefs.seconds===n?"selected":""}>${n} seconds</option>`).join("")}</select></label>
      <label class="switch">Data saver<input type="checkbox" ${prefs.saver?"checked":""}></label><p>Stops automatic playback and uses smaller poster images where available. Tap Play or hold a poster to start a trailer.</p>
      <button class="mint">Save settings</button>
      ${account?'<h3>Account</h3><button class="quiet" id="manage">Picture & sign out</button>'+(typeof account.code==="object"?'<button class="quiet" id="backup">Create recovery file</button>':""):""}<p role="status"></p>`);
    let banner=journal.banner;
    const msg=body.lastChild,save=body.querySelector(".mint");
    body.querySelector("[type=file]").onchange=async ev=>{
      save.disabled=true;
      try{
        banner=await thumbnail(ev.target.files[0],true);
        msg.textContent="Banner ready. Save to apply.";
      }catch{msg.textContent="Choose an image under 12 MB.";}
      save.disabled=false;
    };
    body.querySelector("#clear-art").onclick=()=>{banner="";msg.textContent="Automatic banner selected.";};
    const restoreSettings=()=>{
      sheet.lastElementChild.replaceWith(body);
      sheet.setAttribute("aria-label","Settings");
      sheet.querySelector("header strong").textContent="Settings";
      sheet.querySelector("header button").onclick=()=>sheet.close();
      sheet.oncancel=null;
    };
    body.querySelector("#pick-four").onclick=()=>chooseTitles(journal.four||[],4,ids=>{
      journal.four=ids;saveJournal();restoreSettings();
    },restoreSettings);
    if(account){
      body.querySelector("#manage").onclick=()=>{sheet.close();accountPage(false);};
      if(body.querySelector("#backup"))body.querySelector("#backup").onclick=()=>backupPanel();
    }
    save.onclick=()=>{
      if(account)journal.display=body.querySelector("input").value.trim();
      journal.banner=banner;
      const [auto,saver]=body.querySelectorAll("[type=checkbox]");
      Object.assign(prefs,{auto:auto.checked,saver:saver.checked,seconds:+body.querySelector("select").value});
      write("playback",prefs);saveJournal();sheet.close();showProfile();
    };
  }


  function downloadFile(blob,name){
    const link=document.createElement("a");
    link.href=URL.createObjectURL(blob);
    link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  }
  async function recoveryKey(phrase,salt){
    const key=await crypto.subtle.importKey("raw",bytes.encode(phrase.normalize("NFC")),"PBKDF2",false,["deriveKey"]);
    return crypto.subtle.deriveKey({name:"PBKDF2",iterations:600000,hash:"SHA-256",salt},key,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  }
  async function sealRecovery(code,phrase){
    const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await recoveryKey(phrase,salt);
    const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,bytes.encode(JSON.stringify(code)));
    return new Blob([salt,iv,cipher],{type:"application/octet-stream"});
  }
  async function unlockRecovery(file,phrase){
    if(!file||file.size>2048)throw Error();
    const raw=new Uint8Array(await file.arrayBuffer());
    const key=await recoveryKey(phrase,raw.slice(0,16));
    const data=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw.slice(16,28)},key,raw.slice(28));
    const {id,secret,salt}=JSON.parse(new TextDecoder().decode(data));
    if(![id,secret].every(x=>/^[a-f0-9]{64}$/.test(x))||!/^[a-f0-9]{32}$/.test(salt))throw Error();
    return {id,secret,salt};
  }
  function backupPanel(restore=false){
    const body=panel("Account recovery",`<p>Use a recovery file and a separate passphrase to sign in if you forget your password. This grants full account access. Store them separately and keep both private. It won’t change your original password.</p>
      ${restore?'<label>Recovery file<input type="file"></label>':""}
      <label>Recovery passphrase<input type="password" autocomplete="off" placeholder="12 or more characters"></label>
      ${restore?"":'<label>Repeat passphrase<input type="password" autocomplete="off"></label>'}
      <button class="mint">${restore?"Restore access":"Download encrypted file"}</button><p role="status"></p>`,restore?undefined:settings);
    const btn=body.querySelector("button");
    btn.onclick=async()=>{
      const [first,again]=body.querySelectorAll("[type=password]");
      const msg=body.lastChild;
      btn.disabled=true;
      try{
        if(!restore){
          if(first.value.length<12||first.value!==again.value)throw Error("Enter the same 12+ character passphrase twice.");
          const blob=await sealRecovery(account.code,first.value);
          if(!body.isConnected)return;
          downloadFile(blob,"Frame-recovery.bin");
          first.value=again.value="";
          msg.textContent="Keep your recovery file somewhere safe.";
        }else{
          const code=await unlockRecovery(body.querySelector("[type=file]").files[0],first.value).catch(()=>{throw Error("Check your recovery file and passphrase.");});
          const user=await exchange(code);
          if(!body.isConnected||account||!user)return;
          await enterAccount(user);
          sheet.close();showProfile();
        }
      }catch(err){msg.textContent=err.message;}finally{btn.disabled=false;}
    };
  }
  function recoveryButton(form){
    const b=document.createElement("button");
    b.type="button";b.textContent="Sign in with recovery file";
    b.onclick=()=>backupPanel(true);form.append(b);
  }

  // Local recent activity is scoped to the current account and can be cleared.
  function activityKey(){
    return "recent-"+(account?.code?.id|| (account?"legacy-"+account.base.name:"guest"));
  }
  let activityOwner,activity;
  function recent(){
    if(activityOwner!==activityKey()){
      activityOwner=activityKey();
      activity=read(activityOwner,{films:[],queries:[],signals:{}});
    }
    return activity;
  }
  function historyList(){
    return recent().films.map(m=>bank.get(m.id)||register({...m,loaded:false,cast:[]}));
  }
  function rememberFilm(m){
    const a=recent();
    a.films=[brief(m),...a.films.filter(x=>x.id!==m.id)].slice(0,40);
    write(activityOwner,a);
  }
  function historyPanel(){
    const body=panel("History",`<p>Recently viewed on this device</p><button class="quiet">Clear recent films, searches & viewing preferences</button>
      <div class="history-grid">${posters(historyList())||"<p>No recent films.</p>"}</div>
      <h3>Not interested</h3>${Object.entries(journal.hidden||{}).map(([id,m])=>`<button class="quiet" data-restore="${+id}">Restore · ${ehtml(m.title)}</button>`).join("")||"<p>No hidden films.</p>"}`);
    body.querySelector(".quiet").onclick=()=>{
      activity={films:[],queries:[],signals:{}};write(activityKey(),activity);historyPanel();
    };
    body.querySelectorAll("[data-restore]").forEach(b=>b.onclick=()=>{
      delete journal.hidden[b.dataset.restore];saveJournal();historyPanel();
    });
  }
  let queryTimer;
  search.addEventListener("input",()=>{
    clearTimeout(queryTimer);
    const q=search.value.trim().slice(0,100);
    if(view!=="explore"||q.length<2)return;
    const owner=activityKey();
    queryTimer=setTimeout(()=>{
      if(owner!==activityKey()||view!=="explore"||search.value.trim()!==q)return;
      const a=recent();a.queries=[q,...a.queries.filter(x=>x!==q)].slice(0,8);write(owner,a);
    },1000);
  });
  function learnGenres(weights){
    const add=(m,n)=>{for(const g of m?.genres||[]){
      const k=normalizedGenre(g);weights.set(k,(weights.get(k)||0)+n);
    }};
    for(const m of watchedRecords.values())add(m,.35);
    for(const [id,n] of Object.entries(journal.notes||{}))if(n.score)add(bank.get(+id),(n.score-5.5)*.5);
    for(const m of Object.values(journal.hidden||{}))add(m,-1);
    for(const m of Object.values(recent().signals))add(m,m.weight);
  }
  const actorFilms=new Map();
  function actorBoost(m){
    for(const key of favoriteActors){
      if(actorFilms.get(key)?.has(m.tmdbId)||m.cast?.includes(actors.get(key)?.name))return 1.6;
    }
    return 0;
  }
  async function actorIds(key){
    if(!actorFilms.has(key)){
      const ids=new Set(localFilms(key).map(f=>+f.id));
      actorFilms.set(key,ids);
      try{for(const c of await creditsFor(key))ids.add(+c.id);}catch{}
    }
    return [...actorFilms.get(key)];
  }
  function signal(m,weight){
    const a=recent();
    delete a.signals[m.id];
    a.signals[m.id]={genres:m.genres,weight};
    const keys=Object.keys(a.signals);
    if(keys.length>100)delete a.signals[keys[0]];
    write(activityOwner,a);
  }
  let visit;
  setInterval(()=>{
    if(document.hidden||view!=="feed"||filmDialog.open||sheet.open||!$("#filters").hidden){visit=null;return;}
    const m=bank.get(Number(currentCard?.dataset.id));
    if(!m)return;
    if(visit?.m!==m){
      if(visit && performance.now()-visit.start<1700&&!visit.played)signal(visit.m,-.12);
      visit={m,start:performance.now(),played:0};
    }
    if(!visit.recorded&&performance.now()-visit.start>=1800){rememberFilm(m);visit.recorded=true;}
    let playing=false;
    try{playing=playback?.host===currentCard && playback.player?.getPlayerState?.()===1;}catch{}
    if(playing){
      visit.played+=.5;
      if([10,30,60].includes(visit.played))signal(m,visit.played/60);
    }
  },500);
  let titleHold;
  function cancelTitle(){clearTimeout(titleHold?.timer);titleHold=null;}
  feed.addEventListener("pointerdown",ev=>{
    cancelTitle();
    const title=ev.target.closest(".movie-info h2");
    if(!title||!ev.isPrimary)return;
    const card=title.closest(".movie"),m=bank.get(+card.dataset.id);
    titleHold={x:ev.clientX,y:ev.clientY,timer:setTimeout(()=>{
      if(card===currentCard) dismissPanel(m);
    },550)};
  });
  feed.addEventListener("pointermove",ev=>{if(titleHold&&Math.hypot(titleHold.x-ev.clientX,titleHold.y-ev.clientY)>9)cancelTitle();});
  for(const name of ["pointercancel","pointerup","scroll"])feed.addEventListener(name,cancelTitle);
  function dismissPanel(m){
    const body=panel("Your mix",`<h2>${ehtml(m.title)}</h2><p>Hide this film from Home and recommend fewer similar titles. Restore it in Profile → History.</p><button class="mint">Not interested</button>`);
    body.querySelector("button").onclick=()=>{
      (journal.hidden||={})[m.id]={title:m.title,genres:m.genres};
      saveJournal();sheet.close();
      if(filmDialog.open)filmDialog.close();
      if(view==="feed")render();
    };
  }


  const rackCache=new Map();
  function requestRack(path,params={}){
    const key=path+JSON.stringify(params);
    if(rackCache.get(key)?.until>Date.now())return rackCache.get(key).task;
    const task=api(path,params).then(data=>{
      if(!data.results?.length)throw Error();
      return data.results.filter(x=>x.poster_path&&!x.adult).map(x=>register(normalizeMovie(x)));
    }).catch(err=>{rackCache.delete(key);throw err;});
    if(rackCache.size>40)rackCache.delete(rackCache.keys().next().value);
    rackCache.set(key,{task,until:Date.now()+900000});return task;
  }
  function discover(params){
    return requestRack("/discover",{sort_by:"popularity.desc","primary_release_date.lte":localDateISO(),page:1,...params});
  }
  function shelfIcon(i){
    const paths=["M3 17l7-7 4 4 7-9m-7 0h7v7","M12 3l3 6 6 1-4.5 4.5 1 6-5.5-3-5.5 3 1-6L3 10l6-1z","M4 5h16v15H4zM8 3v4m8-4v4M4 10h16","M6 4l13 8-13 8z","M5 3h14v18l-7-5-7 5z","M4 21a8 7 0 0 1 16 0M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0","M3 9l5-6h8l5 6-9 12zM3 9h18M8 9l4 12 4-12"];
    return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${paths[i]}"/></svg>`;
  }
  async function favoriteShelf(){
    const keys=[...favoriteActors].reverse().slice(0,4);
    const lists=await Promise.all(keys.map(actorIds));
    const ids=[...new Set(Array.from({length:15},(_,i)=>lists.map(a=>a[i])).flat().filter(Boolean))];
    const films=ids.map(id=>bank.get(-id)).filter(Boolean);
    if(!prefs.saver){
      for(const id of ids.filter(id=>!bank.has(-id)).slice(0,6)){
        if(view!=="explore"||search.value)break;
        try{films.push(await fullMovie({tmdbId:id}));}catch{}
      }
    }
    return films;
  }
  function drawExplore(){
    const queries=recent().queries;
    grid.innerHTML=queries.length?`<div class="pills recent-search"><button>Clear searches</button>${queries.map(q=>`<button>${ehtml(q)}</button>`).join("")}</div>`:"";
    grid.scrollTop=0;watchTiles();
    grid.querySelectorAll(".recent-search button").forEach((b,i)=>b.onclick=()=>{
      if(!i){recent().queries=[];write(activityKey(),recent());drawExplore();return;}
      search.value=b.textContent;render();
    });
    const tomorrow=new Date(localDateISO()+"T12:00Z");
    tomorrow.setUTCDate(tomorrow.getUTCDate()+1);
    const newToMe=m=>!isSavedMovie(m)&&!isWatched(m)&&!journal.hidden?.[m.id];
    const liked=byId([...savedMovies]).flatMap(m=>m.genres||[]);
    const genre=genreList.filter(g=>liked.includes(g.name)).sort((a,b)=>liked.filter(x=>x===b.name).length-liked.filter(x=>x===a.name).length)[0];
    const rows=[
      ["Trending this week",async heading=>{
        try{return await requestRack("/trending/movie/week");}
        catch{heading.textContent="Popular now";return discover({});}
      }],
      ["Highest rated",()=>discover({"vote_count.gte":500,sort_by:"vote_average.desc"})],
      ["Recently released",()=>discover({"vote_count.gte":20,sort_by:"primary_release_date.desc"})],
      ["Coming soon",()=>discover({"primary_release_date.lte":null,"primary_release_date.gte":tomorrow.toISOString().slice(0,10),sort_by:"primary_release_date.asc"})],
      ["Based on your watchlist",async()=>genre?(await discover({with_genres:genre.id})).filter(newToMe).sort((a,b)=>tasteScore(b)-tasteScore(a)):[],
        "Save a film to build your recommendations."],
      ["Favorite actors",favoriteShelf,"Like an actor to see their films here."],
      ["Hidden gems",async()=>{
        const films=await discover({sort_by:"vote_average.desc","vote_count.gte":80,page:3});
        return films.filter(m=>m.votes<3000&&newToMe(m));
      }]
    ];
    rows.forEach(([title,load,hint],i)=>{
      const section=document.createElement("section");
      section.innerHTML=`<h2>${shelfIcon(i)}<span>${title}</span></h2><div class="rack"></div>`;
      grid.append(section);
      const rack=section.lastChild;
      async function fill(){
        rack.innerHTML='<i class="shimmer"></i>'.repeat(6);
        try{
          const list=await load(section.querySelector("span"));
          if(!section.isConnected)return;
          if(list.length)rack.innerHTML=posters(list);
          else rack.textContent=((i===4&&!genre)||(i===5&&!favoriteActors.size))?hint:"No films available yet.";
        }catch{
          rack.innerHTML='<button class="retry-rack">Couldn’t load films · Retry</button>';
          rack.firstChild.onclick=fill;
        }
      }
      if(typeof IntersectionObserver==="undefined")fill();
      else{
        const io=new IntersectionObserver(entries=>{
          if(!section.isConnected)return io.disconnect();
          if(entries.some(x=>x.isIntersecting)){io.disconnect();fill();}
        },{root:grid,rootMargin:"180px"});
        io.observe(section);
      }
    });
  }
  function providerRows(lt,url){
    const groups={flatrate:"Stream",free:"Free",ads:"With ads",rent:"Rent",buy:"Buy"};
    return Object.entries(groups).map(([key,label])=>{
      if(!Array.isArray(lt?.[key]))return "";
      const seen=new Set();
      const links=lt[key].map(p=>{
        const name=p?.provider_name?.trim();
        if(!name||seen.has(p.provider_id??name))return "";
        seen.add(p.provider_id??name);
        const logo=/^\/[\w.-]+\.(jpg|png|webp)$/i.test(p.logo_path)
          ? '<img loading="lazy" decoding="async" alt="" width="44" height="44" src="https://image.tmdb.org/t/p/w92'+p.logo_path+'">'
          : "";
        return '<a target="_blank" rel="noopener noreferrer" href="'+ehtml(url)+'" aria-label="'+label+' · '+ehtml(name)+' · Check availability">'+logo+'<span>'+ehtml(name)+'</span></a>';
      }).join("");
      return links?'<div class="provider-row"><h4>'+label+'</h4><div>'+links+'</div></div>':"";
    }).join("");
  }
  function filmExtrasUI(m){
    rememberFilm(m);
    const tools=document.createElement("div");
    tools.className="pills film-tools";
    tools.innerHTML=`<button id="my-review">${reviewLabel(m)}</button><button>+ Collection</button><button>Not interested</button>`;
    $(".film-actions").after(tools);
    tools.firstChild.onclick=()=>review(m);
    tools.children[1].onclick=()=>collections(m);
    tools.lastChild.onclick=()=>dismissPanel(m);
    const section=document.createElement("section");
    section.className="more-films";
    $("#film-cast").after(section);
    const url=m.tmdbId?"https://www.themoviedb.org/movie/"+Number(m.tmdbId)+"/watch?locale=LT":"https://www.justwatch.com/lt";
    section.innerHTML=`<h3>Where to watch · Lithuania</h3><div class="providers"></div>
      <a target="_blank" rel="noopener noreferrer" href="${url}">Check availability</a><small>Streaming data by JustWatch via TMDB</small>
      <h3>Similar films</h3><div class="rack"></div>`;
    const genre=genreList.find(g=>m.genres.includes(g.name));
    const local=()=>[...bank.values()].filter(x=>x.id!==m.id&&x.poster&&x.genres?.some(g=>m.genres.includes(g))).sort((a,b)=>overlap(b)-overlap(a)).slice(0,12);
    const overlap=x=>x.genres.filter(g=>m.genres.includes(g)).length;
    const rack=section.lastChild;
    rack.innerHTML=posters(local());
    if(genre)discover({with_genres:genre.id}).then(items=>{
      const list=items.filter(x=>x.id!==m.id).sort((a,b)=>overlap(b)-overlap(a));
      if(list.length)rack.innerHTML=posters(list);
    }).catch(()=>{});
    if(m.tmdbId)api("/movie/"+m.tmdbId,{append_to_response:"watch/providers"}).then(data=>{
      const lt=data["watch/providers"]?.results?.LT;
      const panel=section.querySelector(".providers");
      const link=/^https:\/\/www\.themoviedb\.org\/movie\//.test(lt?.link)?lt.link:url;
      section.querySelector("a").href=link;
      panel.addEventListener("error",event=>{
        if(event.target.matches("img")) event.target.remove();
      },true);
      panel.innerHTML=providerRows(lt,link);
    }).catch(()=>{});
  }

  const normalPoster=posterAttributes;
  posterAttributes=m=>normalPoster(prefs.saver&&m.poster?{...m,poster:smallArt(m.poster)}:m);
  function smallArt(url){
    return prefs.saver?url.replace("image.tmdb.org/t/p/w780/","image.tmdb.org/t/p/w342/"):url;
  }
  const shareLink=shareMovie;
  shareMovie=async id=>{
    const m=bank.get(id);
    if(!m)return;
    const body=panel("Share film",`<div class="card-preview shimmer"></div><button class="mint">Share link</button><button class="quiet" disabled>Creating card…</button>`);
    const [preview,link,card]=body.children;
    link.onclick=()=>{sheet.close();shareLink(id);};
    const canvas=document.createElement("canvas");
    canvas.width=720;canvas.height=1080;
    const c=canvas.getContext("2d");
    c.fillStyle="#101816";c.fillRect(0,0,720,1080);
    const pic=new Image();pic.crossOrigin="anonymous";pic.src=m.poster;
    try{await pic.decode();c.drawImage(pic,0,0,720,1080);}catch{}
    const shade=c.createLinearGradient(0,0,0,1080);
    shade.addColorStop(0,"#000a");shade.addColorStop(.32,"#0000");shade.addColorStop(.68,"#0007");shade.addColorStop(1,"#040807");
    c.fillStyle=shade;c.fillRect(0,0,720,1080);
    c.fillStyle="#acf0cd";c.font="bold 48px sans-serif";c.fillText("frame.",40,76);
    c.fillStyle="white";c.font="bold 52px sans-serif";
    const lines=[""];
    for(const word of m.title.split(" ")){
      if(lines.at(-1)&&c.measureText(lines.at(-1)+" "+word).width>630)lines.push("");
      lines[lines.length-1]=(lines.at(-1)+" "+word).trim();
    }
    lines.forEach((line,i)=>c.fillText(line,40,952-(lines.length-1-i)*60,640));
    c.font="28px sans-serif";c.fillText([m.year,...m.genres.slice(0,3)].filter(Boolean).join("   ·   "),40,1015,640);
    if(!body.isConnected)return;
    preview.classList.remove("shimmer");preview.append(canvas);
    canvas.toBlob(blob=>{
      if(!blob)return;
      card.disabled=false;
      const file=new File([blob],"frame.jpg",{type:"image/jpeg"});
      const can=navigator.canShare?.({files:[file]});
      card.textContent=can?"Share card":"Download card";
      card.onclick=async()=>{
        if(can)try{await navigator.share({files:[file],title:m.title});return;}catch(err){if(err.name==="AbortError")return;}
        downloadFile(blob,file.name);
      };
    },"image/jpeg",.92);
  };
  let edge;
  document.addEventListener("touchstart",ev=>{
    const t=ev.touches[0];
    edge=ev.touches.length===1&&t.clientX<28&&!ev.target.closest("input,textarea,select,.rack,.cast-strip")?t:null;
  },{passive:true});
  document.addEventListener("touchcancel",()=>edge=null);
  document.addEventListener("touchend",ev=>{
    const t=ev.changedTouches[0],start=edge;edge=null;
    if(!start||t.clientX-start.clientX<75||Math.abs(t.clientY-start.clientY)>45)return;
    if(sheet.open)sheet.querySelector("header button").click();
    else if(!$("#filters").hidden)closeFilters();
    else if(filmDialog.open){
      const back=$(".pf-return")||(!previous.hidden&&previous);
      if(back)back.click();else filmDialog.close();
    }
  },{passive:true});
  document.addEventListener("click",ev=>{
    const btn=ev.target.closest("[data-watched],[data-save],#details-save,[data-actor]");
    if(!btn||matchMedia("(prefers-reduced-motion: reduce)").matches)return;
    const r=(btn.querySelector("svg")||btn).getBoundingClientRect();
    const flash=document.createElement("span");
    flash.className="pulse-icon";flash.innerHTML=btn.hasAttribute("data-watched")?eyeIcon:icon("heart");
    flash.style.left=r.left+r.width/2+"px";flash.style.top=r.top+r.height/2+"px";
    (filmDialog.open?filmDialog:document.body).append(flash);
    setTimeout(()=>flash.remove(),480);
  },true);


  // Drag one card, but remember the settled landscape layout for the whole feed.
  const widePhone = matchMedia("(orientation:landscape) and (max-height:550px) and (pointer:coarse)");
  let wideVideo = read("wide-video", false) === true;
  let drag = null;
  let suppressTap = false;

  function syncWideToggle(toggle) {
    toggle.setAttribute("aria-expanded", String(!wideVideo));
    toggle.setAttribute("aria-label", wideVideo ? "Show movie details" : "Hide movie details");
  }

  function syncWideFeed() {
    feed.classList.toggle("wide-video", wideVideo);
    feed.querySelectorAll(".wide-toggle").forEach(syncWideToggle);
  }

  function endDrag(card) {
    card.classList.remove("wide-drag");
    card.style.removeProperty("--drag-width");
  }

  function setWideVideo(card, expanded) {
    endDrag(card);
    if (expanded === wideVideo) return;
    wideVideo = expanded;
    syncWideFeed();
    write("wide-video", wideVideo);
  }

  function cancelSlide() {
    if (drag?.moving) endDrag(drag.card);
    drag = null;
  }
  syncWideFeed();
  widePhone.addEventListener("change", cancelSlide);
  feed.addEventListener("scroll", () => {
    if (drag && Math.abs(feed.scrollTop - drag.card.offsetTop) > 8) cancelSlide();
  }, {passive:true});
  new MutationObserver(records => {
    if (feed.hidden || (drag && !drag.card.isConnected)) cancelSlide();
    for (const record of records) {
      for (const node of record.addedNodes) {
        const toggle = node.querySelector?.(".wide-toggle");
        if (toggle) syncWideToggle(toggle);
      }
    }
  }).observe(feed, {childList:true, attributes:true, attributeFilter:["hidden"]});

  feed.addEventListener("pointerdown", e => {
    suppressTap = false;
    if (!widePhone.matches || !e.isPrimary || e.button !== 0) return;
    const card = e.target.closest(".movie");
    if (!card || Math.abs(card.offsetTop - feed.scrollTop) > 8) return;
    const panel = card.querySelector(".movie-info");
    const start = panel.getBoundingClientRect().left - card.getBoundingClientRect().left;
    if (!wideVideo && !e.target.closest(".movie-info,.movie-actions,.wide-toggle")) return;
    drag = {card, id:e.pointerId, x:e.clientX, y:e.clientY, start, width:panel.offsetWidth,
      expanded:wideVideo, time:e.timeStamp, moving:false};
  });
  feed.addEventListener("pointermove", e => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    const card = drag.card;
    if (!drag.moving) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 9) return;
      if (Math.abs(dx) < Math.abs(dy)*1.25) { drag=null; return; }
      drag.moving = true;
      suppressTap = true;
      cancelHold();
      cancelTap();
      card.setPointerCapture?.(e.pointerId);
      card.classList.add("wide-drag");
    }
    const width = Math.min(card.clientWidth, Math.max(card.clientWidth-drag.width, drag.start+dx));
    card.style.setProperty("--drag-width", width+"px");
  });
  function finishSlide(e) {
    if (!drag || (e.pointerId != null && drag.id !== e.pointerId)) return;
    const swipe = drag;
    drag = null;
    if (!swipe.moving) return;
    const dx = e.clientX - swipe.x;
    const threshold = e.timeStamp-swipe.time < 250 ? 26 : swipe.width*.28;
    const commit = e.type === "pointerup" && Math.abs(dx) >= threshold;
    setWideVideo(swipe.card, commit ? dx > 0 : swipe.expanded);
  }
  window.addEventListener("pointerup",finishSlide);
  window.addEventListener("pointercancel",finishSlide);
  window.addEventListener("blur",finishSlide);
  feed.addEventListener("click", e => {
    if (suppressTap && e.detail !== 0) {
      suppressTap = false;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const button = e.target.closest(".wide-toggle");
    if (button && widePhone.matches) {
      const card = button.closest(".movie");
      setWideVideo(card, !wideVideo);
    }
  }, true);

  const trailerCache = new Map();
  async function trailerKeys(movie) {
    const details = await fullMovie(movie).catch(()=>movie);
    const {imdbId}=details;
    const videos=(details.trailerVideos || []).filter(t=>t.type==="Trailer")
      .sort((a,b)=>Number(!!b.official)-Number(!!a.official));
    const vimeo=videos.find(t=>t.site==="Vimeo" && /^\d{5,12}$/.test(t.key))?.key;
    const ids=videos.filter(t=>t.site==="YouTube").map(t=>t.key);
    if (/^tt\d+$/.test(imdbId || "")) {
      if (!trailerCache.has(imdbId)) {
        const result = fetch("https://v3-cinemeta.strem.io/meta/movie/" + imdbId + ".json", {signal:AbortSignal.timeout(10000)})
          .then(async r => {
            if (!r.ok) throw Error("Trailer lookup failed");
            const {meta} = await r.json();
            return (meta?.trailers || []).filter(t=>t.type==="Trailer").map(t=>t.source);
          }).catch(()=>{trailerCache.delete(imdbId);return [];});
        trailerCache.set(imdbId,result);
      }
      ids.push(...await trailerCache.get(imdbId));
    }
    const keys=[...new Set(ids.filter(id=>/^[\w-]{11}$/.test(id)))];
    if (!keys.length && vimeo) return ["vimeo:"+vimeo];
    return keys;
  }

  let apiReady;
  function youtube() {
    if (window.YT?.Player) return Promise.resolve(window.YT);
    if (!apiReady) apiReady = new Promise((resolve,reject) => {
      const script = document.createElement("script");
      const fail = () => {clearTimeout(timer);script.remove();apiReady=null;reject(Error("Player unavailable"));};
      const timer = setTimeout(fail,12000);
      window.onYouTubeIframeAPIReady = () => {clearTimeout(timer);resolve(window.YT);};
      script.onerror=fail;
      script.src="https://www.youtube.com/iframe_api";
      document.head.append(script);
    });
    return apiReady;
  }

  const AUTO_MS = 5000;
  const ios = typeof navigator !== "undefined" &&
    (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
     (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1));

  const HOLD_MS = 550;
  let vimeoSDK;
  function loadVimeo() {
    if(window.Vimeo?.Player) return Promise.resolve(window.Vimeo);
    if(!vimeoSDK) vimeoSDK=new Promise((resolve,reject)=>{
      const script=document.createElement("script");
      const timeout=setTimeout(failed,4500);
      function failed(){
        clearTimeout(timeout);
        script.remove();
        vimeoSDK=null;
        reject(Error("Vimeo unavailable"));
      }
      script.src="https://player.vimeo.com/api/player.js";
      script.onerror=failed;
      script.onload=()=>{
        clearTimeout(timeout);
        if(window.Vimeo?.Player) resolve(window.Vimeo);
        else failed();
      };
      document.head.append(script);
    });
    return vimeoSDK;
  }

  // Keep the tap in the original player session so iOS receives a user gesture.
  function playPrompt(card,play){
    const area=document.createElement("div");
    area.className="trailer-prompt";
    const button=document.createElement("button");
    button.type="button";
    button.setAttribute("aria-label","Play trailer");
    button.innerHTML='<svg viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M10 6.8a1.6 1.6 0 0 1 2.4-1.4l15 9.2a1.65 1.65 0 0 1 0 2.8l-15 9.2a1.6 1.6 0 0 1-2.4-1.4Z"/></svg>';
    button.onclick=event=>{event.stopPropagation();play();};
    area.append(button);
    card.append(area);
    return area;
  }
  function waitForPlay(session,valid,play){
    if(!valid()||session.awaitingTap)return;
    clearTimeout(session.timeout);
    clearTimeout(session.audioTimeout);
    session.awaitingTap=true;
    session.layer.classList.remove("starting","playing");
    session.sound.hidden=true;
    session.loading?.remove();
    session.resume=()=>{
      if(!valid()||!session.awaitingTap)return;
      session.awaitingTap=false;
      session.prompt?.remove();
      session.sound.hidden=false;
      session.layer.classList.add("starting");
      session.host.append(session.loading);
      play();
    };
    session.prompt=playPrompt(session.host,session.resume);
  }

  async function startVimeo(session,id,valid,fallback) {
    const {host,detail}=session;
    session.timeout=setTimeout(fallback,6500);
    try {
      const Vimeo=await loadVimeo();
      if(!valid()) return;
      const layer=session.layer=document.createElement("div");
      layer.className="trailer-layer "+(detail?"detail-player":"feed-player starting");
      const frame=document.createElement("iframe");
      frame.title="Movie trailer";
      frame.allow="autoplay; fullscreen; picture-in-picture";
      frame.src="https://player.vimeo.com/video/"+id+"?dnt=1&playsinline=1&muted=1&controls="+(detail?1:0);
      layer.append(frame);
      host.append(layer);
      const player=new Vimeo.Player(frame);
      let playing=false,muted=true;
      const adapter=session.player={
        destroy(){player.destroy().catch(()=>{});},
        getPlayerState:()=>playing?1:2,
        isMuted:()=>muted,
        getVolume:()=>muted?0:100,
        setVolume(value){player.setVolume(value/100).catch(()=>{});},
        mute(){muted=true;player.setMuted(true).catch(()=>{});},
        unMute(){muted=false;player.setMuted(false).catch(()=>{muted=true;});},
        playVideo(){player.play().catch(fallback);}
      };
      player.on("error",fallback);
      player.on("ended",()=>{if(valid()) stopTrailer();});
      player.on("volumechange",data=>{if(valid()) muted=data.muted || data.volume===0;});
      player.on("playing",()=>{
        if(!valid() || playing) return;
        playing=true;
        session.awaitingTap=false;
        session.prompt?.remove();
        clearTimeout(session.timeout);
        session.loading?.remove();
        layer.classList.remove("starting");
        layer.classList.add("playing");
        if(detail) host.classList.add("ready");
        if(soundWanted && !ios && !session.triedAudio) session.setSound(true);
      });
      await player.ready();
      if(!valid()) return;
      setupSound(session,host,adapter,valid);
      const attempt=()=>player.play().catch(error=>{
        if(!valid()||playing)return;
        if(!detail && error?.name==="NotAllowedError"){
          waitForPlay(session,valid,()=>{
            session.timeout=setTimeout(fallback,6500);
            attempt();
          });
        }else fallback();
      });
      await attempt();
    } catch {fallback();}
  }

  let playback, currentCard, countdown, hold;
  let soundWanted = read("trailer-sound", true) !== false;
  let ignoreRelease = false;

  function clearCountdown() {
    if (!countdown) return;
    clearTimeout(countdown.timer);
    countdown.badge?.remove();
    countdown = null;
  }

  function cancelHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    hold.ring.remove();
    hold = null;
  }

  function stopTrailer() {
    clearCountdown();
    cancelHold();
    const old = playback;
    playback = null;
    if (!old) return;
    clearTimeout(old.timeout);
    clearTimeout(old.audioTimeout);
    clearInterval(old.soundCheck);
    old.prompt?.remove();
    old.loading?.remove();
    old.sound?.remove();
    try { old.player?.destroy(); } catch { /* Frame already detached on suspend. */ }
    old.layer?.remove();
    old.detailHost?.resetPlayer();
  }

  const speaker = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9h4l5-4v14l-5-4H3Z"/>';
  function setupSound(session, host, player, valid) {
    const button = session.sound = document.createElement("button");
    button.type = "button";
    button.className = "trailer-sound header-button";
    if (session.detail) host.insertBefore(button, session.layer);
    else $("#restart-button").before(button);

    function display(muted) {
      const label = muted ? "Tap for sound" : "Mute";
      if (button.title === label) return;
      button.title = label;
      button.setAttribute("aria-label", label);
      button.classList.toggle("quiet", muted);
      const waves = muted ? "M16 10l5 5m0-5-5 5" : "M16 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12";
      button.innerHTML = speaker + '<path d="' + waves + '"/></svg>';
    }

    session.setSound = enabled => {
      session.muted = !enabled;
      if (enabled) {
        player.unMute();
        if (player.getVolume() === 0) player.setVolume(80);
      } else {
        player.mute();
      }
      display(session.muted);
    };
    button.onclick = () => {
      if (!valid()) return;
      session.triedAudio = true;
      soundWanted = session.muted;
      write("trailer-sound", soundWanted);
      session.setSound(soundWanted);
      // Some browsers require unMute and playVideo to run inside the same tap.
      if (soundWanted) player.playVideo();
    };
    session.setSound(false);
    // YouTube can change volume independently, including from its details controls.
    session.soundCheck = setInterval(() => {
      if (!valid() || player.getPlayerState() !== 1) return;
      session.muted = player.isMuted() || player.getVolume() === 0;
      display(session.muted);
    }, 500);
  }

  async function playTrailer(movie, host, detail, manual, preloadKeys = null) {
    // Reuse the same iframe on a tap, hold or timer completion.
    if (!detail && playback?.preparing && playback.host === host) {
      playback.request(manual);
      return;
    }
    const knownKeys = countdown?.card === host ? countdown.keys : null;
    if (!preloadKeys) stopTrailer();
    const session = playback = {detail, host, preparing: !!preloadKeys, manual};
    if (detail) session.detailHost = host;
    session.request = byHand => {
      clearCountdown();
      cancelHold();
      session.preparing = false;
      session.manual = byHand;
      if (!detail) {
        session.loading = document.createElement("span");
        session.loading.className = "trailer-countdown";
        session.loading.textContent = "Starting trailer…";
        session.loading.setAttribute("role", "status");
        host.append(session.loading);
      }
      session.begin?.();
    };
    if (!preloadKeys) session.request(manual);
    const valid = () => playback === session && host.isConnected && !document.hidden &&
      (detail ? $("#details-dialog").open : currentCard === host && !$("#details-dialog").open);
    const fail = () => {
      if (!valid()) return;
      stopTrailer();
      if (detail) host.resetPlayer(true);
      else if (session.manual) toast("Trailer unavailable for this film.");
    };
    try {
      const keys = preloadKeys || knownKeys || await trailerKeys(movie);
      if (!valid()) return;
      if (!keys.length) return fail();
      if(keys[0].startsWith("vimeo:")) {
        return startVimeo(session,keys[0].slice(6),valid,fail);
      }
      const YT = await youtube();
      if (!valid()) return;
      const layer = session.layer = document.createElement("div");
      layer.className = detail ? "trailer-layer detail-player" : "trailer-layer feed-player";
      const mount = document.createElement("div");
      layer.append(mount);
      host.append(layer);
      let index = 0;
      session.timeout = setTimeout(fail, 12000);
      session.player = new YT.Player(mount, {
        host: "https://www.youtube-nocookie.com",
        videoId: keys[0],
        playerVars: {mute:1, playsinline: 1, controls: detail ? 1 : 0, iv_load_policy: 3, rel: 0, origin: location.origin},
        events: {
          onReady({target}) {
            if (!valid()) return;
            const iframe=target.getIframe?.();
            if(iframe && !iframe.allow.includes("autoplay")) iframe.allow+="; autoplay";
            target.mute();
            session.begin = () => {
              // Reveal the inline frame before asking WebKit to start playback.
              layer.classList.add("starting");
              setupSound(session, host, target, valid);
              // A blocked sound request may deliver several events for one attempt.
              // Coalesce them and wait for the muted player to settle.
              let retries=0, retryPending=false;
              session.retry = (blocked=false) => {
                if (!valid() || session.awaitingTap) return;
                // A second explicit denial after a muted retry needs a tap.
                const denied = blocked && !detail && retries>0 && target.getPlayerState()!==1;
                if(retryPending && !denied) return;
                clearTimeout(session.audioTimeout);
                if (denied || retries>=2) {
                  retryPending=false;
                  if(detail) return fail();
                  return waitForPlay(session,valid,()=>{
                    session.setSound(false);
                    session.timeout=setTimeout(fail,12000);
                    session.audioTimeout=setTimeout(check,1800);
                    target.playVideo();
                  });
                }
                retryPending=true;
                session.triedAudio=true;
                session.setSound(false);
                session.audioTimeout=setTimeout(()=>{
                  if(!valid()) return;
                  retries++;
                  session.audioTimeout=setTimeout(check,1800);
                  target.playVideo();
                },retries ? 500 : 120);
              };
              function check() {
                if(!valid()) return;
                retryPending=false;
                const state=target.getPlayerState();
                if(state===1) session.started();
                else if(state!==3) session.retry();
                else session.audioTimeout=setTimeout(check,1000);
              }
              session.started = () => {
                clearTimeout(session.timeout);
                clearTimeout(session.audioTimeout);
                retryPending=false;
                session.awaitingTap=false;
                session.prompt?.remove();
                session.sound.hidden=false;
                session.loading?.remove();
                layer.classList.remove("starting");
                layer.classList.add("playing");
                if (detail) host.classList.add("ready");
                // Unmuting without a gesture can immediately pause inline video on iOS.
                if(!session.triedAudio && soundWanted && !ios) {
                  session.triedAudio=true;
                  session.audioTimeout=setTimeout(check,900);
                  session.setSound(true);
                }
              };
              const startInline=()=>{
                if(!valid()) return;
                session.audioTimeout=setTimeout(check,1500);
                target.playVideo();
              };
              if(ios && !session.manual && typeof requestAnimationFrame==="function") {
                requestAnimationFrame(()=>requestAnimationFrame(startInline));
              } else startInline();
            };
            if (!session.preparing) session.begin();
          },
          onAutoplayBlocked() {
            if (valid()) session.retry?.(true);
          },
          onStateChange({data}) {
            if (!valid()) return;
            if (data === 1) session.started?.();
            if (data === 0) stopTrailer();
          },
          onError() {
            if (!valid() || ++index >= keys.length) return fail();
            if (session.preparing) session.player.cueVideoById(keys[index]);
            else session.player.loadVideoById(keys[index]);
          }
        }
      });
    } catch { fail(); }
  }

  async function showDetailTrailer(movie, host) {
    const button = $("#film-play");
    const play = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3l15 9-15 9Z"/></svg>';
    host.resetPlayer = (failed = false) => {
      button.setAttribute("aria-expanded", "false");
      button.innerHTML = play + (failed ? "Retry" : "Trailer");
      host.classList.remove("ready");
      host.hidden = true;
    };
    host.resetPlayer();
    try {
      if (!(await trailerKeys(movie)).length || !host.isConnected) return;
    } catch { return; }
    button.hidden = false;
    button.onclick = () => {
      if (playback?.host === host) return stopTrailer();
      button.innerHTML = '<span class="return-arrow">'+icon("arrow")+'</span>Back';
      button.setAttribute("aria-expanded", "true");
      host.hidden = false;
      playTrailer(movie, host, true, true);
    };
  }

  function scheduleTrailer(card) {
    const movie = bank.get(Number(card.dataset.id));
    if (!movie) return;
    const prefs=window.framePlayback;
    const manualOnly=prefs && (!prefs.auto || prefs.saver);
    const delay=prefs?.seconds ? prefs.seconds*1000 : AUTO_MS;
    const duration=Math.min(3000,delay);
    const pending = countdown = {deadline: performance.now() + delay};
    const valid = () => countdown === pending && card === currentCard && card.isConnected;
    // Skip fast swipes and only promise playback once a trailer is listed.
    pending.timer = setTimeout(async () => {
      try {
        const keys = await trailerKeys(movie);
        if (!valid()) return;
        if (!keys.length) return clearCountdown();
        pending.card = card;
        pending.keys = keys;
        if(manualOnly){
          pending.badge=playPrompt(card,()=>{if(valid())playTrailer(movie,card,false,true);});
          return;
        }
        const preferVimeo=keys[0].startsWith("vimeo:");
        (preferVimeo ? loadVimeo() : youtube()).catch(() => {}); // Warm up the API before the countdown.
        pending.timer = setTimeout(showCountdown, Math.max(0, pending.deadline - performance.now() - duration));
        function showCountdown() {
          if (!valid()) return;
          pending.deadline = performance.now() + duration;
          // On iOS warm the API, but avoid embedding a full-screen invisible
          // player while the standalone app settles its viewport.
          if (!ios && !preferVimeo) playTrailer(movie, card, false, false, keys);
          const badge = pending.badge = document.createElement("button");
          badge.type = "button";
          badge.className = "trailer-countdown";
          badge.setAttribute("aria-label", "Play trailer now");
          badge.innerHTML = '<svg viewBox="0 0 12 14" aria-hidden="true"><path fill="currentColor" d="M1 1L11 7 1 13Z"/></svg><span></span><i></i>';
          badge.onclick = () => { if (valid()) playTrailer(movie, card, false, true); };
          card.append(badge);
          const label = badge.querySelector("span");
          const line = badge.querySelector("i");
          line.style.animationDuration = duration+"ms";
          function tick() {
            if (!valid()) return;
            const left = pending.deadline - performance.now();
            if (left <= 0) {
              if (hold) {
                pending.timer = setTimeout(tick, 50);
                return;
              }
              playTrailer(movie, card, false, false);
              return;
            }
            const seconds = Math.ceil(left / 1000);
            label.textContent = "Trailer in " + seconds + "s";
            pending.timer = setTimeout(tick, Math.ceil(left - (seconds - 1) * 1000));
          }
          tick();
        }
      } catch {
        if (valid()) clearCountdown();
      }
    }, 350);
  }

  function syncTrailer() {
    const blocked = window.frameSheetOpen || view !== "feed" || feed.hidden || document.hidden ||
      !$("#filters").hidden || $("#details-dialog").open;
    const candidate = blocked ? null : feed.children[Math.round(feed.scrollTop / Math.max(1, feed.clientHeight))];
    const next = candidate?.matches(".movie") ? candidate : null;
    if (next === currentCard) return;
    if (!playback?.detail) stopTrailer();
    currentCard = next;
    if (next) scheduleTrailer(next);
  }

  feed.addEventListener("pointerdown", e => {
    cancelHold();
    ignoreRelease = false;
    const card = e.target.closest(".movie");
    if (e.target.closest(".movie-info h2") || (playback && !playback.preparing) || !card || card !== currentCard || e.target.closest("button,a") ||
        !e.isPrimary || e.button !== 0) return;
    const bounds = card.getBoundingClientRect();
    const ring = document.createElement("span");
    ring.className = "trailer-hold";
    ring.setAttribute("aria-hidden", "true");
    ring.innerHTML = '<svg viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" pathLength="100"/><path fill="white" d="M20 16l12 8-12 8Z"/></svg>';
    ring.style.left = Math.max(30, Math.min(bounds.width - 30, e.clientX - bounds.left)) + "px";
    const y = e.clientY - bounds.top;
    ring.style.top = (y < 185 ? y + 65 : y - 65) + "px";
    ring.style.setProperty("--hold-duration", HOLD_MS + "ms");
    card.append(ring);
    hold = {x: e.clientX, y: e.clientY, ring, timer: setTimeout(() => {
      if (card !== currentCard) return cancelHold();
      ignoreRelease = true;
      playTrailer(bank.get(Number(card.dataset.id)), card, false, true);
    }, HOLD_MS)};
  });
  feed.addEventListener("pointermove", e => {
    if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 10) cancelHold();
  });
  for (const type of ["pointerup", "pointercancel", "blur"]) window.addEventListener(type, cancelHold);
  feed.addEventListener("click", e => {
    if (e.target.closest("button,a") || ignoreRelease) return;
    if (playback && !playback.preparing && currentCard?.contains(e.target)) {
      if(playback.awaitingTap) playback.resume();
      else stopTrailer();
    }
  });
  feed.addEventListener("scroll", syncTrailer, {passive: true});
  new MutationObserver(syncTrailer).observe(feed, {childList: true, attributes: true, attributeFilter: ["hidden"]});
  for (const el of [$("#details-dialog"), $("#filters")]) {
    new MutationObserver(syncTrailer).observe(el, {attributes: true, attributeFilter: ["hidden","open"]});
  }
  function resetTrailer() {
    ignoreRelease = false;
    stopTrailer();
    currentCard = null;
  }
  $("#details-dialog").addEventListener("close", () => {
    ++detailsVersion;
    resetTrailer();
    $("#details-dialog").classList.remove("film-page");
    $("#details-content").replaceChildren();
    syncTrailer();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) resetTrailer();
    else resumeFeed();
  });
  window.addEventListener("pagehide", resetTrailer);
  function resumeFeed() {
    if (document.hidden) return;

    syncTrailer();
  }
  window.addEventListener("pageshow", resumeFeed);
  style.textContent += `
    .trailer-countdown, .trailer-hold {
      position:absolute;
      z-index:2;
      background:rgba(12,12,12,.76);
      border:1px solid #ffffff40;
      color:#fff;
      border-radius:32px;
      backdrop-filter:blur(16px);
      -webkit-backdrop-filter:blur(16px);
      box-shadow:0 2px 12px #0002;
    }
    .trailer-countdown {
      top:126px;
      left:30px;
      padding:9px 14px 11px;
      overflow:hidden;
      font-size:11px;
      font-weight:600;
      font-variant-numeric:tabular-nums;
      display:flex;
      align-items:center;
      gap:7px;
    }
    button.trailer-countdown {animation:trailer-appear 420ms ease-out both}
    span.trailer-countdown {animation:trailer-appear 300ms 350ms ease-out both;pointer-events:none}
    .trailer-countdown svg {width:9px;height:11px}
    .trailer-countdown i {
      position:absolute;
      inset:auto 0 0;
      height:3px;
      background:#90cea1;
      transform-origin:left;
      animation:trailer-fill linear both;
    }
    @keyframes trailer-fill {from{transform:scaleX(0)} to{transform:scaleX(1)}}
    .trailer-hold {
      transform:translate(-50%,-50%);
      pointer-events:none;
      animation:trailer-appear 100ms ease-out both;
    }
    @keyframes trailer-appear {from{opacity:0} to{opacity:1}}
    .trailer-hold svg {width:46px;height:46px}
    .trailer-hold circle {
      fill:none;
      stroke:#90cea1;
      stroke-width:3;
      stroke-linecap:round;
      stroke-dasharray:100;
      transform:rotate(-90deg);
      transform-origin:center;
      animation:trailer-ring var(--hold-duration) linear both;
    }
    @keyframes trailer-ring {from{stroke-dashoffset:100} to{stroke-dashoffset:0}}
    .trailer-layer iframe {width:100%;height:100%;border:0;display:block}
    .feed-player {
      position:absolute;
      inset:0;
      z-index:-1;
      background:#080808;
      display:grid;
      align-items:center;
      opacity:0;
      pointer-events:none;
      transition:opacity .5s ease;
    }
    .trailer-prompt {
      position:absolute;inset:0 auto 0 0;width:var(--stage,100%);z-index:2;
      display:grid;place-items:center;pointer-events:none;transition:width var(--slide,0s)
    }
    .trailer-prompt button {
      pointer-events:auto;display:grid;place-items:center;width:68px;height:68px;padding:0;
      color:#fff;background:#090c0ebd;border:1px solid #ffffff70;border-radius:50%;
      box-shadow:0 4px 22px #0006;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)
    }
    .trailer-prompt svg {width:35px;height:35px;pointer-events:none}
    @media(prefers-reduced-motion:no-preference){
      .trailer-prompt button {animation:trailer-appear 220ms ease-out both}
    }
    .feed-player.starting {opacity:.55;transition:opacity .2s ease}
    .feed-player.playing {opacity:1}
    .feed-player iframe {height:min(100%,56.25vw)}
    .detail-player {aspect-ratio:16/9;margin-top:12px}
    .header-button.trailer-sound {
      width:40px;height:40px;min-height:40px;flex:none;padding:0;border-radius:50%;
      transition:background .22s,color .22s,transform .18s;
    }
    #details-dialog.film-page {
      position:fixed;inset:0;width:100%;height:100dvh;max-width:none;max-height:none;
      padding:0;margin:0;border:0;border-radius:0;background:#0d0d0e;overflow:hidden;
    }
    .film-page #details-content {
      height:100%;overflow:auto;overscroll-behavior:contain;
      padding-bottom:calc(30px + env(safe-area-inset-bottom));
      --edge:max(17px, (100% - 900px) / 2);
    }
    .film-page .details-body {padding:calc(64px + env(safe-area-inset-top)) 24px;text-align:center}
    .film-hero {position:relative;isolation:isolate;display:flex;align-items:end;
      min-height:clamp(310px,46dvh,520px);padding:calc(98px + env(safe-area-inset-top)) var(--edge) 0}
    .film-art,.film-hero::before {position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center 32%;z-index:-2}
    .film-hero::before {content:"";z-index:-1;background:linear-gradient(#0003,transparent 23%,#0d0d0eab 62%,#0d0d0e)}
    .film-intro {display:flex;align-items:end;gap:clamp(14px,3vw,26px);width:100%;text-shadow:0 2px 8px #0009}
    .film-cover {width:clamp(78px,23vw,152px);aspect-ratio:2/3;object-fit:cover;border-radius:7px;box-shadow:0 3px 20px #0006}
    .film-genre {font-size:10px;letter-spacing:1.2px;text-transform:uppercase;line-height:1.5;color:#eee}
    .film-intro h2 {margin:7px 0 12px;font:800 clamp(24px,6.6vw,48px)/1.08 Manrope,sans-serif;letter-spacing:-.04em;overflow-wrap:anywhere}
    .film-intro .metadata {text-shadow:none;gap:5px}
    .film-body {margin:0 var(--edge)}
    .film-actions {display:flex;gap:8px;align-items:center;margin:22px 0 18px;flex-wrap:wrap}
    .film-actions button {white-space:nowrap;display:inline-flex;gap:7px;align-items:center;justify-content:center;
      width:auto;margin:0;min-height:40px;padding:8px 14px;font-size:13px;font-weight:600;
      color:#eee;border-radius:22px;border:1px solid #ffffff20;background:#202021}
    .film-actions svg {width:18px;height:18px}
    .film-actions button[aria-pressed=true] {color:#90cea1;border-color:#90cea166}
    #details-save[aria-pressed=true] svg {fill:currentColor}
    #film-play {background:#fafafa;color:#111}
    .detail-trailer {display:flex;flex-direction:column;align-items:center;gap:8px}
    .detail-trailer:not(.ready)::before {content:"Loading trailer…";color:#bbb;padding:8px}
    .detail-trailer .trailer-sound {order:2}
    .detail-player {width:100%;margin:0;max-width:740px}
    .film-story {font-size:clamp(15px,2vw,17px);line-height:1.65;color:#ddd;margin:0 0 24px}
    .detail-trailer:not([hidden]) + .film-story {margin-top:20px}
    #film-cast {scroll-margin-top:calc(68px + env(safe-area-inset-top));border-top:1px solid #272728;padding-top:16px}
    .cast-heading {display:flex;align-items:center;justify-content:space-between}
    .cast-heading h3 {display:flex;align-items:center;gap:10px;margin:0;font:600 22px/1.3 Arial,sans-serif}
    .cast-heading h3::before {content:"";width:4px;height:25px;border-radius:4px;background:#90cea1}
    .cast-heading button {padding:10px 0 10px 14px;font:16px Arial,sans-serif;color:#90cea1}
    #film-cast h4 {font:bold 12px Arial,sans-serif;color:#90cea1;text-transform:uppercase;letter-spacing:1.7px;margin:13px 0 11px}
    .cast-strip {display:grid;grid-auto-flow:column;grid-auto-columns:clamp(92px,25vw,140px);
      gap:10px;overflow-x:auto;touch-action:pan-x pan-y;scroll-snap-type:x proximity;
      overscroll-behavior-x:contain;scrollbar-width:thin;margin-bottom:26px}
    .expanded .cast-strip {grid-auto-flow:row;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));row-gap:20px}
    .cast-tile {min-width:0;scroll-snap-align:start;font:clamp(13px,1.8vw,15px)/1.25 Arial,sans-serif;overflow-wrap:anywhere}
    .cast-photo {position:relative;display:grid;place-items:center;aspect-ratio:2/3;background:linear-gradient(145deg,#383839,#1d1d1f);color:#aaa;font-size:22px}
    .cast-photo img {position:absolute;width:100%;height:100%;inset:0;object-fit:cover}
    .cast-photo button {position:absolute;bottom:3px;left:3px;width:33px;height:33px;display:grid;place-items:center;
      border:1px solid #ffffff38;background:#080808aa;border-radius:50%;color:white;touch-action:pan-x pan-y}
    .cast-photo svg {width:21px;height:21px}
    .cast-photo button[aria-pressed=true] svg {fill:#fff}
    .cast-tile b {display:block;font-weight:400;margin:5px 0 2px}
    .cast-tile > span,.film-credit {color:#bbb}
    .film-credit,.crew-toggle {display:block;width:100%;text-align:left;padding:14px 0;border-top:1px solid #262628;font-size:16px;line-height:1.45}
    .film-credit strong,.crew-toggle {font-weight:600;color:white}
    .crew-toggle::after {content:"›";float:right;color:#888;font:24px/20px Arial}
    .expanded .crew-toggle::after {transform:rotate(-90deg)}
    .film-footer {border-top:1px solid #262628;color:#aaa;font-size:13px}
    .film-footer a {text-decoration:none;color:#ccc}
    @media(max-width:650px) {
      .film-actions {gap:5px}
      .film-actions button {flex:1 0 auto;padding:8px 5px;gap:4px;font-size:11px}
      .film-actions svg {width:15px;height:15px}
      .cast-strip:not(.expanded) {margin-right:-17px;padding-right:17px;scrollbar-width:none}
      .film-intro .runtime {margin-left:0}
    }
    @media(max-width:360px) {
      .film-actions button {flex-direction:column;border-radius:12px}
    }

    .cast-tile {position:relative;cursor:pointer}
    .open-person {position:absolute;inset:0;width:100%;touch-action:pan-x pan-y}
    .cast-photo button {z-index:1}
    .cast-photo button[aria-pressed=true] {color:#90cea1}
    .cast-photo button[aria-pressed=true] svg {fill:currentColor}
    .people {padding:calc(76px + env(safe-area-inset-top)) 0 24px}
    .person-inner {margin:0 var(--edge)}
    .people h2 {margin:6px 0 20px;font:800 clamp(29px,6vw,46px)/1.1 Manrope,sans-serif;letter-spacing:-.04em}
    .person-label {font:700 11px Manrope,sans-serif;text-transform:uppercase;letter-spacing:1.6px;color:#90cea1}
    .person-hero {aspect-ratio:2.2;position:relative;overflow:hidden;border-radius:12px;background:#161616}
    .person-hero img,.person-portrait img,.credit-art img {width:100%;height:100%;object-fit:cover;position:absolute;inset:0}
    .person-hero span {position:absolute;inset:auto 0 0;padding:52px 15px 14px;font-size:13px;background:linear-gradient(transparent,#000d)}
    .person-intro {display:grid;grid-template-columns:clamp(110px,31%,195px) 1fr;gap:clamp(16px,3vw,30px);margin:24px 0;padding-bottom:24px;border-bottom:1px solid #282828}
    .person-portrait,.credit-art {position:relative;display:grid;place-items:center;aspect-ratio:2/3;align-self:start;overflow:hidden;border-radius:9px;background:linear-gradient(#303030,#181818)}
    .person-portrait img {object-position:center top}
    .person-facts {font-weight:600;line-height:1.5;margin-bottom:8px}
    .person-bio {font-size:14px;line-height:1.55;color:#bbb}
    .person-bio p {margin:0;white-space:pre-line}
    .person-bio p:not(.long) {display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}
    .person-bio button,.person-bio a {color:#90cea1;font-size:12px;padding:8px 10px 8px 0;text-decoration:none}
    .person-bio a {color:#aaa}
    .person-like {display:flex;align-items:center;gap:8px;border-radius:24px;background:#fff;color:#111;font-weight:700;padding:11px 18px;margin-top:12px}
    .person-like svg {width:18px;height:18px}
    .person-like[aria-pressed=true] {background:#20332a;color:#a6e2b6}
    .person-like[aria-pressed=true] svg {fill:currentColor}
    .film-label {margin:12px 0}
    .person-films button {padding:0;text-align:left;align-self:start;touch-action:pan-x pan-y}
    .person-status,.people-empty {color:#aaa;line-height:1.6;grid-column:1/-1}
    .person-status {font-size:12px}
    #liked-grid {display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:20px 12px}
    @media(min-width:651px) {
      #liked-grid,.people.expanded .cast-strip {grid-template-columns:repeat(auto-fill,minmax(136px,1fr))}
      .person-bio {font-size:16px}
    }
    @media(max-width:650px) {
      .navigation .nav-button {min-width:0;width:20%;padding:8px 2px}
    }
    .people.frame-profile {position:relative;isolation:isolate;min-height:100%;padding:0 0 32px;background:#080808}
    .pf-cover {position:absolute;inset:0 0 auto;height:calc(190px + env(safe-area-inset-top));z-index:-1;
      background:linear-gradient(130deg,#386153,#253440 60%,#526359) center 36%/cover}
    .pf-cover:after {content:"";position:absolute;inset:0;background:linear-gradient(#08080855,#080808af 39%,#080808 95%)}
    .pf-head {display:flex;align-items:center;justify-content:space-between;gap:12px;padding:calc(94px + env(safe-area-inset-top)) var(--edge) 32px}
    .pf-head button,.pf-form button:not(.primary) {padding:0;min-height:36px;text-align:left;color:#b9b9be;font-size:13px}
    #pf-name {display:block;font:800 clamp(28px,6vw,42px)/1.16 Manrope,sans-serif;letter-spacing:-.04em;color:white;overflow-wrap:anywhere}
    #pf-avatar {display:grid;place-items:center;position:relative;width:clamp(84px,22vw,115px);aspect-ratio:1;flex:none;border-radius:50%;
      background:linear-gradient(145deg,#303435,#101011);border:1px solid #ffffff44;font:700 33px Manrope,sans-serif;color:white}
    #pf-avatar img {position:absolute;inset:0;width:100%;border-radius:50%}
    #pf-avatar svg {height:42%;width:42%;color:#bbb}
    #pf-avatar span {position:absolute;right:0;bottom:0;background:#99dab7;color:#091c15;border:3px solid #080808;border-radius:50%;width:29px;height:29px;display:grid;place-items:center}
    #pf-avatar span svg {width:16px;height:16px;fill:currentColor;color:inherit}
    #profile-tabs {display:flex;border-bottom:1px solid #272727;padding:0 var(--edge)}
    #profile-tabs button {display:grid;justify-items:center;flex:1;padding:10px 0 12px;gap:7px;color:#999;font-size:11px;border-bottom:2px solid transparent}
    #profile-tabs button[aria-pressed=true] {border-color:white;color:white}
    .back-pill,.pf-form button.pf-return.back-pill {
      display:inline-flex;align-items:center;gap:7px;min-height:44px;margin:0;
      border-radius:999px;background:#080808bb;backdrop-filter:blur(16px);
      border:1px solid #ffffff36;padding:0 16px 0 12px;color:#fff;font-size:15px;font-weight:600
    }
    .back-pill span,.return-arrow {display:flex}
    .back-pill svg,.return-arrow svg {width:21px;height:21px;transform:rotate(180deg)}
    #details-dialog > .back-pill,.pf-form button.pf-return.back-pill {
      position:absolute;top:calc(12px + env(safe-area-inset-top));left:16px;z-index:3
    }
    #details-dialog:has(.actor-back:not([hidden]),.pf-return,#filters:not([hidden])) #close-details {display:none}
    #details-dialog:not(.film-page) #details-content {padding-top:calc(56px + env(safe-area-inset-top))}
    #details-content a[target="_blank"]::after {
      content:"";display:inline-block;width:.92em;height:.92em;margin-left:.25em;vertical-align:-.05em;
      background:center/contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23ddd' stroke-width='2' stroke-linejoin='round' stroke-linecap='round'%3E%3Cpath d='M3 13 13 3M5 3h8v8'/%3E%3C/svg%3E")
    }
    #filters {width:min(440px,100%);height:100dvh;background:#101011;color:#fff;display:grid;
      grid-template-rows:auto minmax(0,1fr) auto;overflow:hidden;padding:0;
      --panel-left:max(20px,env(safe-area-inset-left));--panel-right:max(20px,env(safe-area-inset-right))}
    #filters .panel-header {align-items:center;padding:calc(10px + env(safe-area-inset-top)) var(--panel-right) 10px var(--panel-left);
      border-bottom:1px solid #ffffff14}
    #filter-options {min-height:0;overflow-y:auto;overscroll-behavior:contain;
      padding:6px var(--panel-right) 16px var(--panel-left);scrollbar-width:thin}
    #reset-filters {color:#9fe0bf;font-size:15px;font-weight:600;min-height:44px;padding:0 6px}
    #filters-title {margin:10px 0 0;font:800 28px Manrope,sans-serif;letter-spacing:-1px}
    #filters .field-label {margin:20px 0 12px;padding-top:18px;border-top:1px solid #ffffff17;font-size:16px;font-weight:600}
    #filters .field-label small,#filters .year-sliders label {font-size:12px;color:#aaa;font-weight:500}
    #filters output {padding:6px 10px;background:#99dab714;color:#a6e2bf;border-radius:10px;font-size:13px}
    #genres {gap:7px}
    #genres button {border-radius:24px;padding:9px 13px;font-size:13px;min-height:38px;color:#ddd;background:#1a1a1c}
    #genres button.selected {background:#a6e2bf;border-color:#a6e2bf;color:#091910;font-weight:600}
    #filters input[type=range] {height:32px;accent-color:#a6e2bf}
    #filters .range-ends {font-size:11px;color:#aaa}
    #filters .filter-footnote {font-size:12px;color:#aaa;line-height:1.55;margin:20px 0 0}
    .filter-actions {padding:12px var(--panel-right) calc(12px + env(safe-area-inset-bottom)) var(--panel-left);
      border-top:1px solid #ffffff14}
    #apply-filters {margin:0;border-radius:25px;min-height:48px;font-size:15px;background:#a6e2bf;color:#091910}
    #filters.list-panel .live-credit {display:none}
    #filters .live-credit {margin:0 0 calc(18px + env(safe-area-inset-bottom))}
    #filters .panel-header .back-pill {flex:none}
    .collection-tools {gap:8px;flex-wrap:wrap}
    .collection-tools [role=status] {margin-left:auto;font-variant-numeric:tabular-nums}
    .list-filters {display:inline-flex;align-items:center;justify-content:center;gap:6px;
      height:44px;padding:0 13px;border-radius:24px;border:1px solid #ffffff36;
      background:#191919;font-size:14px;font-weight:600;color:#fff}
    .list-filters svg {width:17px;height:17px}
    .list-filters[aria-pressed=true] {border-color:#a6e2bf88;color:#a6e2bf;background:#99dab711}
    .collection-tools {display:flex;flex:none;align-items:center;justify-content:space-between;
      margin:0 30px 16px;color:#aaa;font-size:13px}
    @media(max-width:750px){.collection-tools {margin-inline:18px}}
    #profile-tools {margin:0;padding:16px var(--edge) 0}
    #profile-results {padding:20px var(--edge)}
    .profile-films {display:grid;grid-template-columns:repeat(auto-fill,minmax(min(29%,128px),1fr));gap:18px 10px}
    .profile-films button {display:flex;flex-direction:column;gap:5px;text-align:left;font-size:12px;padding:0}
    .profile-films img {width:100%;aspect-ratio:2/3;object-fit:cover;border-radius:7px;background:#222}
    .profile-films small,.pf-form p,.pf-empty {color:#aaa;line-height:1.55}
    .pf-empty {display:grid;justify-items:center;gap:8px;text-align:center;padding:11vh 16px}
    .pf-empty svg {width:42px;height:42px;margin-bottom:12px;color:#777}
    .pf-empty b {font-size:18px;color:white}
    .pf-form {margin:auto;max-width:460px;padding:calc(74px + env(safe-area-inset-top)) 24px}
    .pf-form h2 {font:800 30px Manrope,sans-serif;letter-spacing:-1px}
    .pf-form label {display:block;margin:20px 0}
    .pf-form label.pf-picker {display:flex;align-items:center;gap:14px;cursor:pointer;position:relative;width:fit-content}
    .pf-editor {text-align:center}
    .pf-editor label.pf-picker {flex-direction:column;margin:32px auto 16px;color:#a6e2bf;font-weight:600}
    .pf-editor .pf-preview {width:min(52vw,208px);height:auto;aspect-ratio:1}
    .pf-editor .pf-preview svg {width:40%;height:40%}
    .pf-editor .primary:disabled {opacity:.4;cursor:default}
    .pf-editor button.pf-cancel {margin-right:0;color:white}
    .pf-picker input {position:absolute;width:1px;height:1px;opacity:0}
    .pf-picker:focus-within .pf-preview {outline:2px solid #99dab7;outline-offset:3px}
    .pf-preview {display:grid;place-items:center;width:58px;height:58px;border:1px solid #ffffff38;background:#222;border-radius:50%;overflow:hidden}
    .pf-preview svg {width:27px;height:27px;color:#ddd}
    .pf-preview img {width:100%;height:100%;object-fit:cover}
    .pf-picker small {display:block;margin-top:3px;color:#aaa}
    .pf-form input:not([type=checkbox]):not([type=file]) {display:block;border-radius:10px;border:1px solid #444;color:white;background:#181818;font-size:16px;width:100%;margin-top:8px;padding:13px}
    .pf-form button:not(.primary) {margin:10px 16px 0 0;color:#a6e2bf;min-height:44px}
    .pf-form input {accent-color:#99dab7}
    .trailer-sound.quiet {background:#fff;color:#111;border-color:#fff}
    @media(max-width:650px) {
      .trailer-countdown {left:16px;top:calc(105px + env(safe-area-inset-top,0px))}
      .header-button.trailer-sound {width:37px;height:37px;min-height:37px}
    }
    .back-pill:focus {outline:none;box-shadow:none}
    html.keyboard-nav .back-pill:focus-visible {border-color:#a6e2bf;color:#a6e2bf}
    .wide-toggle,.wide-summary {display:none}
    .wide-cast button {grid-template-columns:minmax(0,1fr)}
    @media (orientation:landscape) and (max-height:550px) and (pointer:coarse) {
      body {--rail:48px;display:grid;grid-template-columns:var(--rail) minmax(0,1fr);grid-template-rows:minmax(0,1fr);
        padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
      body .sidebar {position:static;height:auto;min-height:0;padding:0;justify-content:center;
        border:0;border-right:1px solid #ffffff17;overflow-y:auto}
      .sidebar .brand,.sidebar .tagline,.sidebar .sidebar-bottom,.navigation .nav-button .count,
      .navigation .nav-button .nav-text,.header-button .button-text,body[data-view="feed"] #page-title {display:none}
      .sidebar .navigation {display:flex;flex-direction:column;align-items:center;width:100%;height:auto;gap:2px;margin:auto}
      .sidebar .navigation .nav-button {width:44px;min-width:0;height:clamp(36px,16dvh,48px);padding:0;
        justify-content:center;align-items:center;border-radius:14px}
      .navigation .nav-button.active {background:#ffffff10;color:#a6e2bf}
      .navigation .nav-button svg {width:21px;height:21px}
      body #main {position:relative;inset:auto;min-height:0;height:100%;--bar:44px;--media:min(62%,calc(100% - 276px))}
      #main > .header {height:var(--bar);padding:3px 8px!important;background:#090909;gap:4px}
      body[data-view="feed"] #main .header {justify-content:flex-end}
      .header h1 {font-size:20px}
      .header-actions {gap:4px}
      .header-actions .header-button,.header-actions .header-button.trailer-sound {
        min-height:38px;width:38px;height:38px;padding:0}
      body[data-view="feed"] #main .tabs {left:14px;top:0;height:var(--bar);gap:clamp(10px,2.4vw,25px);
        z-index:5;max-width:calc(100% - 155px);overflow-x:auto;scrollbar-width:none}
      .tabs button {font-size:12px;padding:12px 0}
      #main #feed {top:var(--bar);height:auto;bottom:0}
      .movie .poster,.movie .backdrop {inset:0;width:var(--media);height:100%;object-fit:contain}
      .movie .backdrop {object-fit:cover;filter:blur(32px) brightness(.42)}
      .movie::after {display:none}
      /* Use the full split pane, then reserve the rail's mirror on the right
         as the drawer clears it. The player fits the original video ratio. */
      .movie .feed-player {
        inset:0 auto 0 0;display:block;height:100%;background:#000;
        max-width:calc(100% - var(--rail) - env(safe-area-inset-left) + env(safe-area-inset-right))
      }
      .movie .trailer-prompt {max-width:calc(100% - var(--rail) - env(safe-area-inset-left) + env(safe-area-inset-right))}
      .movie .feed-player iframe {
        position:absolute;inset:0;margin:0;width:100%;height:100%;min-width:0;min-height:0
      }
      .movie .trailer-countdown {top:10px;left:10px;font-size:10px;padding:7px 11px 9px}
      .movie .movie-info {inset:0 0 0 var(--media);display:flex;flex-direction:column;align-items:flex-start;
        padding:clamp(10px,4dvh,22px) 14px 10px 18px;background:#101012;border-left:1px solid #ffffff12}
      .movie-info .movie-genres {font-size:9px;color:#a6e2bf;letter-spacing:1.3px;white-space:nowrap;
        max-width:100%;overflow:hidden;text-overflow:ellipsis;margin:0 0 5px;flex:none}
      .movie-info .movie-subtitle {display:none}
      .movie .movie-info h2 {font-size:clamp(18px,5.9dvh,28px);line-height:1.1;letter-spacing:-.7px;
        margin:0 0 7px;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;flex:none}
      .movie-info .metadata {font-size:11px;gap:5px;flex:none}
      .movie-info .runtime {margin-left:3px}
      .wide-summary {display:flex;flex-direction:column;justify-content:center;gap:12px;
        min-height:0;flex:1;width:100%;overflow:hidden;padding:7px 0}
      .wide-summary p {font-size:clamp(12px,3.3dvh,15px);line-height:1.42;color:#c4c4ca;margin:0;
        display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;overflow:hidden}
      .wide-cast {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;flex:none}
      .wide-cast button {padding:0;display:grid;justify-items:center;gap:5px;font-size:10px;color:#eee;min-width:0}
      .wide-cast img {width:clamp(30px,10dvh,48px);aspect-ratio:1;border-radius:50%;object-fit:cover;object-position:50% 30%}
      .wide-cast span {min-width:0;width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .movie-info .details-button {margin:0;min-height:38px;flex:none;font-size:12px;gap:4px;
        padding:0 10px;border-radius:22px}
      .movie .movie-actions {display:flex;right:12px;bottom:10px;gap:5px}
      .movie {--stage:var(--media);--slide:360ms cubic-bezier(.22,.75,.22,1)}
      .wide-video .movie:not(.wide-drag) {--stage:100%}
      .movie.wide-drag {--stage:var(--drag-width);--slide:0s}
      .movie .poster,.movie .backdrop,.movie .feed-player {
        width:var(--stage);transition:width var(--slide), opacity .4s ease}
      .movie .movie-info {left:var(--stage);right:auto;width:calc(100% - var(--media));
        transition:left var(--slide)}
      .movie .movie-actions {right:calc(var(--buttons-edge,12px) + var(--media) - var(--stage));
        transition:right var(--slide)}
      .wide-video .movie:not(.wide-drag) :is(.movie-info,.movie-actions) {
        visibility:hidden;transition:left var(--slide),right var(--slide),visibility 0s 360ms}
      .movie .wide-toggle {display:grid;place-items:center;position:absolute;z-index:2;
        top:50%;left:var(--stage);transform:translate(-100%,-50%);width:38px;height:62px;
        padding:0;transition:left var(--slide)}
      .wide-toggle svg {width:23px;height:46px;padding:4px;border-radius:20px;
        background:#09090999;border:1px solid #ffffff38;color:white;transition:transform var(--slide)}
      .wide-video .wide-toggle svg {transform:rotate(180deg)}
      .movie-actions .action {padding:0;gap:0}
      .movie-actions .action > span:last-child {display:none}
      .movie-actions .action-circle {width:38px;height:38px}
      .movie-actions .action-circle svg {width:19px;height:19px}
      #details-dialog.film-page {padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right);max-height:100dvh}
      #details-dialog > .back-pill,.pf-form button.pf-return.back-pill {left:calc(12px + env(safe-area-inset-left))}
      .detail-trailer .detail-player {width:min(100%,150dvh)}
      #filters .panel-header {padding-block:5px}
      #filters .filter-actions {padding-top:7px;padding-bottom:max(7px,env(safe-area-inset-bottom))}
      #filters #apply-filters {min-height:40px}
      #main #search-wrapper,#main .collection-tools,body[data-view="explore"] #main .tabs {margin:0 14px 9px}
      #main #grid {grid-template-columns:repeat(5,minmax(0,1fr));gap:14px;padding:0 14px 18px}
    }
    @media (orientation:landscape) and (pointer:coarse) and (max-height:340px) {
      #main .movie-info {padding-top:8px}
      .wide-cast img {display:none}
      .wide-summary {gap:5px}
      .wide-summary p {-webkit-line-clamp:2}
    }
    @media (orientation:landscape) and (pointer:coarse) and (max-height:550px) and (max-width:730px) {
      body #main {--media:clamp(50%,calc(100% - 230px),60%)}
      .movie-info .details-button svg {display:none}
      .movie .movie-actions {gap:3px;--buttons-edge:6px}
      .movie .movie-info {padding-left:10px}
      .movie-actions .action-circle {width:34px;height:36px}
    }
    @media(prefers-reduced-motion:reduce) {
      .movie :is(.feed-player,.movie-info,.movie-actions,.poster,.backdrop,.wide-toggle,.wide-toggle svg) {transition:none!important}
      .trailer-countdown i {display:none}
    }
  `;

  style.textContent += `
    #studio {--mint:#a6e2bf;width:min(510px,96vw);padding:0;overflow:hidden;background:#101112;border-color:#ffffff20;
      max-height:min(86dvh,830px);margin:auto;color:#fafafa;font-size:15px}
    #studio[open]{display:flex;flex-direction:column}
    #studio header {display:flex;align-items:center;gap:18px;flex:none;padding:14px 18px;border-bottom:1px solid #ffffff15}
    #studio header strong {white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .studio-body {overflow:auto;overscroll-behavior:contain;padding:20px;min-height:0}
    .studio-body :is(h2,h3),.more-films h3 {margin:0 0 14px;letter-spacing:-.03em}
    .studio-body h3:not(:first-child),.more-films h3 {margin-top:24px}
    .studio-body p,.more-films small,.providers p {line-height:1.55;color:#b5b6b9;font-size:14px;overflow-wrap:anywhere}
    .studio-body label {display:block;margin:16px 0;font-weight:600}
    .studio-body :is(input:not([type=checkbox]),textarea,select),.collection-tools select {
      font:inherit;display:block;width:100%;margin-top:8px;padding:12px;border:1px solid #ffffff25;border-radius:12px;background:#1a1b1d;color:white}
    .studio-body textarea {resize:vertical;min-height:100px}
    .studio-body label.switch,.set-row,.set-row>button:first-child,.new-set {display:flex;gap:12px;align-items:center}
    .switch {justify-content:space-between}
    .switch input {width:23px;height:23px;accent-color:var(--mint)}
    .studio-body :is(.mint,.quiet),.new-set button,.retry-rack{
      width:100%;padding:13px 15px;border-radius:14px;margin:6px 0;background:#ffffff0d;font-weight:600;color:white}
    .studio-body .mint,.new-set button,.numbers button[aria-pressed=true]{background:var(--mint);color:#082116}
    .new-set button {width:auto}
    .set-row {width:100%;padding:12px 0;text-align:left;border-bottom:1px solid #ffffff14;font-size:14px}
    .set-row img {width:42px;height:63px;object-fit:cover;border-radius:6px;flex:none}
    .set-row :is(b,button:first-child){flex:1;overflow-wrap:anywhere;min-width:0;text-align:left}
    .set-row span,.set-row button:not(:first-child){color:var(--mint)}
    .numbers,.metrics,.history-grid,.four,.chart {display:grid;grid-template-columns:repeat(5,1fr);gap:8px}
    .numbers button {background:#ffffff0f;border-radius:12px;min-height:44px}
    .metrics {grid-template-columns:repeat(2,minmax(0,1fr))}
    .metrics div {background:linear-gradient(140deg,#1d2925,#191a1c);border-radius:16px;padding:15px}
    .metrics b {display:block;margin-top:8px;font-size:clamp(18px,4vw,25px);letter-spacing:-.04em}
    .metrics small,.genre-meter {font-size:13px;color:#c0cec7}
    .chart {grid-template-columns:repeat(12,minmax(0,1fr));gap:2px}
    .chart button {display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:8px;min-height:110px;color:#bbb;font-size:11px;padding:0}
    .chart i,.genre-meter i {width:75%;display:block;border-radius:4px;background:#537b6a}
    .chart button[aria-pressed=true] i,.genre-meter i {background:var(--mint)}
    .genre-meter i {height:5px;margin:6px 0 14px}
    .history-grid {grid-template-columns:repeat(3,minmax(0,1fr));margin-top:14px}
    .four {grid-template-columns:repeat(4,minmax(0,1fr));max-width:570px;margin:16px 0}
    .four .mini :is(b,small){display:none}
    .card-preview {max-width:230px;margin:0 auto 15px}
    .card-preview canvas {display:block;width:100%;border-radius:12px}
    #studio-nav {padding:0 var(--edge) 18px}
    .pf-head {padding-bottom:22px}
    .profile-settings {position:absolute;top:calc(12px + env(safe-area-inset-top));right:var(--edge);
      display:grid;place-items:center;width:44px;height:44px;border-radius:50%;
      background:#080808bb;border:1px solid #ffffff36;backdrop-filter:blur(16px)}
    .profile-settings svg {width:21px;height:21px}
    .profile-links {display:grid;grid-template-columns:1fr 1.35fr 1fr;max-width:570px;
      background:linear-gradient(115deg,#18231f,#151817 48%,#171819);border:1px solid #ffffff14;border-radius:16px}
    .profile-links button {position:relative;display:flex;align-items:center;justify-content:center;gap:7px;
      min-height:58px;padding:0 2px;font-size:clamp(12px,3.3vw,15px);font-weight:600;border-radius:14px}
    .profile-links button+button:before {content:"";position:absolute;left:0;height:22px;width:1px;background:#ffffff20}
    .profile-links svg {width:19px;height:19px;fill:none;stroke:#a6e2bf;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
    .profile-links button:is(:hover,:focus-visible) {background:#ffffff09}
    .studio-body.film-picker {display:flex;flex-direction:column;gap:14px;overflow:hidden;height:min(70dvh,740px);padding-block:14px}
    #studio .film-picker :is(input,.mint) {margin:0;flex:none;font-size:16px}
    .film-picker .choose {overflow:auto;overscroll-behavior:contain;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));
      gap:18px 11px;align-content:start;flex:1;min-height:0;padding:3px;scrollbar-width:thin}
    .choose p {grid-column:1/-1}
    .choose button {display:flex;flex-direction:column;text-align:left;gap:4px;padding:0;min-width:0}
    .choice-art {position:relative;width:100%;aspect-ratio:2/3;border-radius:10px;background:#222;margin-bottom:4px;overflow:hidden}
    .choice-art img {width:100%;height:100%;object-fit:cover}
    .choice-art svg {position:absolute;top:7px;right:7px;width:23px;height:23px;
      border-radius:50%;border:1.5px solid #ffffffdf;background:#09090985;fill:none;stroke:transparent;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
    .choose [aria-pressed=true] .choice-art {outline:2px solid var(--mint)}
    .choose [aria-pressed=true] svg {stroke:#0b2419;background:var(--mint);border-color:var(--mint)}
    .choose b {font-size:13px;line-height:1.32;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .choose small {color:#b4b4ba;font-size:12px}
    #studio .new-set input,#studio .new-set button {margin:0;font-size:16px;min-height:46px;min-width:0}
    #studio .new-set button {flex:none}
    .new-set {margin-bottom:14px}
    @media(max-width:350px){.profile-links button{flex-direction:column;gap:4px;min-height:64px}}
    @media(max-height:500px) and (orientation:landscape){
      #studio:has(.film-picker){width:min(94vw,800px);max-height:96dvh}
      .studio-body.film-picker {display:grid;grid-template-columns:1fr auto;grid-template-rows:auto minmax(0,1fr);gap:8px}
      .film-picker .choose {grid-column:1/-1;grid-row:2;grid-template-columns:repeat(5,minmax(0,1fr))}
      #studio .film-picker .mint {width:auto;grid-area:1/2}
      #studio:has(.film-picker) header {padding-block:5px}
    }

    .pills,.collection-tools {display:flex;gap:7px;align-items:center;overflow-x:auto;scrollbar-width:none}
    .pills button,.collection-tools .quick-pick,.collection-tools select {display:inline-flex;align-items:center;justify-content:center;gap:6px;
      white-space:nowrap;flex:none;border-radius:30px;background:#ffffff0b;border:1px solid #ffffff1f;color:#eee;font-size:13px;padding:9px 13px;font-weight:600;min-height:40px}
    .pills svg {width:16px;height:16px}
    .collection-tools {justify-content:flex-start;flex-wrap:wrap}
    .collection-tools select {width:auto;max-width:135px;margin:0;color-scheme:dark;background:#161717}
    .collection-tools .quick-pick {color:#adebc9;background:#15241d;border-color:#a6e2bf40}
    .collection-tools span[role=status]{margin-left:auto}
    .film-tools {margin:12px 0 20px}
    .more-films {padding:6px 0 28px;border-bottom:1px solid #ffffff1c;min-width:0}
    .providers {margin-bottom:14px}
    .provider-row {display:grid;grid-template-columns:74px minmax(0,1fr);gap:10px;padding:14px 0;border-bottom:1px solid #ffffff15}
    .provider-row h4 {margin:0;color:#a6e2bf;font-size:14px;line-height:44px}
    .provider-row>div {display:flex;flex-wrap:wrap;gap:14px 10px}
    .more-films .provider-row a {display:flex;align-items:center;justify-content:center;flex-direction:column;gap:6px;min-height:44px;
      width:72px;color:#e3e3e5;text-align:center;text-decoration:none;font-size:11px;line-height:1.3;overflow-wrap:anywhere}
    .provider-row img {width:44px;height:44px;border-radius:10px;object-fit:cover;background:#202021;box-shadow:0 2px 6px #0005}
    #details-content .provider-row a[target="_blank"]::after {display:none}
    .more-films a {color:#a6e2bf;font-weight:600}
    .more-films small {display:block;font-size:12px;margin:8px 0}
    #main #grid.shelves {display:block;min-width:0;overflow-x:hidden}
    .shelves section {margin:0 0 28px;min-width:0}
    .shelves h2 {display:flex;align-items:center;gap:10px;font-size:clamp(18px,2vw,24px);letter-spacing:-.035em;margin:0 0 14px}
    .shelves h2 svg {width:21px;height:21px;color:#a6e2bf}
    .recent-search {margin-bottom:20px}
    .rack {display:grid;grid-auto-flow:column;grid-auto-columns:clamp(112px,30vw,166px);gap:13px;overflow-x:auto;
      overscroll-behavior-x:contain;scroll-snap-type:x proximity;scrollbar-width:thin;scrollbar-color:#ffffff21 transparent;color:#aaa;font-size:13px;padding-bottom:7px}
    .mini {width:100%;padding:0;display:flex;flex-direction:column;gap:5px;align-items:flex-start;text-align:left;scroll-snap-align:start;
      color:#fafafa;font-size:13px;line-height:1.35;min-width:0;overflow-wrap:anywhere}
    .mini img,.shimmer {display:block;width:100%;aspect-ratio:2/3;background:#1f2021;object-fit:cover;border-radius:9px}
    .mini img {margin-bottom:4px}
    .mini small {margin:0;color:#a4a4a8;font-size:12px}
    .shimmer {background:linear-gradient(105deg,#191a1c 30%,#27292b 48%,#191a1c 66%);background-size:260% 100%}
    .details-body>.shimmer {max-width:240px;margin:10vh auto}
    .reveal .mini {margin:18px auto 0;max-width:175px}
    #watched-notice {display:flex;align-items:center;gap:10px;position:fixed;z-index:200;bottom:calc(86px + env(safe-area-inset-bottom));left:50%;
      transform:translateX(-50%);background:#222425;border:1px solid #ffffff28;box-shadow:0 8px 40px #0008;
      padding:6px 16px;border-radius:19px;width:min(420px,94vw);font-size:14px;color:#fff}
    #watched-notice span {flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #watched-notice button {color:#a6e2bf;min-height:40px;font-weight:700}
    .opening {font:800 44px Manrope,sans-serif;letter-spacing:-.06em}
    .opening span {color:#a6e2bf}
    .movie-info h2 {-webkit-touch-callout:none;user-select:none;-webkit-user-select:none;pointer-events:auto}
    .pulse-icon {position:fixed;z-index:250;color:#a6e2bf;width:28px;height:28px;transform:translate(-50%,-50%);pointer-events:none}
    .pulse-icon svg {width:100%;height:100%}
    .film-hero {background:radial-gradient(ellipse at 30% 5%,var(--art-tone,#253331),transparent 80%)}
    @media(max-width:480px){
      #studio {margin:auto auto 0;width:100%;max-width:100%;border-radius:22px 22px 0 0;padding-bottom:env(safe-area-inset-bottom)}
      .studio-body {padding:16px}
      .pills button,.collection-tools select,.collection-tools .quick-pick {font-size:12px;padding:8px 10px}
      .collection-tools select {max-width:116px}
      .collection-tools:has(.quick-pick) span[role=status]{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
    }
    @keyframes arrive {from{opacity:0;translate:0 10px}to{opacity:1;translate:0 0}}
    @keyframes light {to{background-position:-160% 0}}
    @keyframes pulse {0%{scale:.7}100%{scale:2;opacity:0}}
    @media(prefers-reduced-motion:no-preference){
      .people,.film-hero,.film-body,.studio-body,.opening,.reveal .mini,#grid.shelves section {animation:arrive .28s ease-out}
      .shimmer {animation:light 1.5s linear infinite}
      .pulse-icon {animation:pulse .45s ease-out forwards}
      button:active {scale:.97}
      .mini img {transition:filter .2s}
      .mini:hover img {filter:brightness(1.13)}
    }
    @media(prefers-reduced-motion:reduce){.pulse-icon{display:none}}
    .pills,.rack,.pills button,.rack button {touch-action:pan-x pan-y}
    .rack:not(:has(.mini,.shimmer)) {display:block}
    .film-hero .film-art {opacity:.8}
    .film-hero:has(.film-art) {background:linear-gradient(145deg,var(--art-tone,#364d49),#080808 95%)}

  `;
  if (movies.length) render();
})();

