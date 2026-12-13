package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// A new owner access key for a drive that already exists, for when the owner lost theirs.
//
// The owner key lives in the Worker's DEV_TOKENS secret ({"key": "email"}). Cloudflare never gives a
// secret back, so a lost key can't be shown again: this writes a new one in its place, and the old
// key stops working. People's keys (cxk_…) and the Macs' keys (cxd_…) are kept in the database and
// don't change. Whoever can sign in to the Cloudflare account could change the drive anyway, so being
// signed in is the proof needed.

// driveForKey reads a drive's live settings and checks a new owner key makes sense for it.
func driveForKey(c *CF, worker string) (bindings []Binding, db string, err error) {
	s, err := c.ScriptSettings(worker)
	if err != nil {
		return nil, "", err
	}
	if s == nil || !IsDrive(s.Bindings) {
		return nil, "", fmt.Errorf("“%s” isn’t a drive.", worker)
	}
	bindings, db = liveBindings(s)
	if mode := bindingText(bindings, "AUTH_MODE"); mode != "" && mode != "dev" {
		return nil, "", errors.New("This drive signs people in with their work email (Cloudflare Access), so it has no owner key to replace.")
	}
	return bindings, db, nil
}

// ownerEmailGuess: the drive keeps no copy of the owner's email outside the secret, but the owner made
// its first change (setup saves Welcome.txt with the owner key) and added its first people.
func ownerEmailGuess(c *CF, db string) string {
	for _, sql := range []string{
		"SELECT email FROM changes ORDER BY id LIMIT 1",
		"SELECT added_by AS email FROM people ORDER BY added_at LIMIT 1",
	} {
		rows, err := c.query(db, sql)
		if err == nil && len(rows) > 0 {
			if e, _ := rows[0]["email"].(string); emailRe.MatchString(e) {
				return strings.ToLower(e)
			}
		}
	}
	return ""
}

// newOwnerKey writes a new owner key and waits until the drive accepts it.
func newOwnerKey(c *CF, worker, email string) (key, url string, err error) {
	if _, _, err = driveForKey(c, worker); err != nil {
		return "", "", err
	}
	if url, err = driveURL(c, worker); err != nil {
		return "", "", err
	}
	key = "k_" + randomB64(24)
	tokens := fmt.Sprintf(`{%q:%q}`, key, email)
	if err = c.PutSecrets(worker, map[string]string{"DEV_TOKENS": tokens}); err != nil {
		return "", "", err
	}
	// a changed secret can take a few seconds to reach every Cloudflare location
	for i := 0; ; i++ {
		req, _ := http.NewRequest("GET", url+"/api/v1/me", nil)
		req.Header.Set("Authorization", "Bearer "+key)
		res, e := httpClient.Do(req)
		if e == nil {
			io.Copy(io.Discard, res.Body)
			res.Body.Close()
			if res.StatusCode == 200 {
				return key, url, nil
			}
		}
		if i >= 15 {
			// the key is written; it will work once Cloudflare catches up
			return key, url, nil
		}
		time.Sleep(time.Second)
	}
}
