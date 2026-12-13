package main

// Is there a newer Company Drive Admin? Each Admin puts its own version online, so an old copy would call a drive
// "up to date" against its old version. At start it asks GitHub for the latest release of the project and the
// wizard says so when that one is newer. The only call: an anonymous GET to api.github.com (no data sent).

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Forks set their own: go build -ldflags "-X main.releaseRepo=owner/name"
var releaseRepo = "ruyd/company-drive"

var latest struct {
	sync.Mutex
	version, url string
}

func checkLatestAdmin() {
	go func() {
		req, err := http.NewRequest("GET", "https://api.github.com/repos/"+releaseRepo+"/releases/latest", nil)
		if err != nil {
			return
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", "company-drive-admin")
		res, err := (&http.Client{Timeout: 8 * time.Second}).Do(req)
		if err != nil {
			return
		}
		defer res.Body.Close()
		var r struct {
			Tag  string `json:"tag_name"`
			Page string `json:"html_url"`
		}
		if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&r) != nil || r.Tag == "" {
			return
		}
		latest.Lock()
		latest.version, latest.url = strings.TrimPrefix(r.Tag, "v"), r.Page
		latest.Unlock()
	}()
}

// The newer Admin, if GitHub has one: {version, url}; nil otherwise.
func newerAdmin() map[string]string {
	latest.Lock()
	defer latest.Unlock()
	if latest.version == "" || !versionNewer(latest.version, payloadText("version.txt")) {
		return nil
	}
	return map[string]string{"version": latest.version, "url": latest.url}
}

func versionNewer(a, b string) bool {
	pa, pb := strings.Split(strings.TrimSpace(a), "."), strings.Split(strings.TrimSpace(b), ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			return x > y
		}
	}
	return false
}
