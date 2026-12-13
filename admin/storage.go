package main

// Where the files live: Backblaze B2 (native API v2: what a key may do, buckets, rules, keys) and Cloudflare R2
// (its S3 keys, checked with signed requests; tokens that may create keys). Pasted keys stay in memory and go
// only to their provider.

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

type storage struct {
	R2       bool
	Bucket   string
	Endpoint string
	Region   string
	Prices   string
}

// ---------- Backblaze B2 ----------

var driveCapabilities = []string{"listBuckets", "listFiles", "readFiles", "writeFiles", "deleteFiles"}
var fullCapabilities = []string{"listBuckets", "writeBuckets", "writeKeys"}

type B2 struct {
	AccountID string
	APIURL    string
	Token     string
	S3URL     string
	Allowed   struct {
		Capabilities []string `json:"capabilities"`
		BucketID     string   `json:"bucketId"`
		BucketName   string   `json:"bucketName"`
		NamePrefix   string   `json:"namePrefix"`
	}
}

func b2Authorize(keyID, key string) (*B2, error) {
	req, _ := http.NewRequest("GET", "https://api.backblazeb2.com/b2api/v2/b2_authorize_account", nil)
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(keyID+":"+key)))
	res, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var d struct {
		AccountID          string `json:"accountId"`
		APIURL             string `json:"apiUrl"`
		AuthorizationToken string `json:"authorizationToken"`
		S3APIURL           string `json:"s3ApiUrl"`
		Allowed            json.RawMessage
		Message            string `json:"message"`
	}
	json.NewDecoder(res.Body).Decode(&d)
	if res.StatusCode == 401 {
		return nil, errors.New("Backblaze doesn’t recognise this key. Check both parts were copied whole.")
	}
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("Backblaze said: %s", or(d.Message, fmt.Sprint(res.StatusCode)))
	}
	b := &B2{AccountID: d.AccountID, APIURL: d.APIURL, Token: d.AuthorizationToken, S3URL: d.S3APIURL}
	json.Unmarshal(d.Allowed, &b.Allowed)
	return b, nil
}

func (b *B2) call(name string, body any, out any) error {
	j, _ := json.Marshal(body)
	req, _ := http.NewRequest("POST", b.APIURL+"/b2api/v2/"+name, bytes.NewReader(j))
	req.Header.Set("Authorization", b.Token)
	res, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		var e struct{ Message string }
		json.Unmarshal(raw, &e)
		return fmt.Errorf("%s", or(e.Message, fmt.Sprintf("%s failed (%d)", name, res.StatusCode)))
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

// The bucket rules the drive relies on: on B2 a delete only hides a file and an overwrite keeps the old copy,
// so without the first rule those are billed forever. The drive keeps its own old versions under _versions/.
func b2Lifecycle(versionDays int) []map[string]any {
	return []map[string]any{
		{"fileNamePrefix": "", "daysFromUploadingToHiding": nil, "daysFromHidingToDeleting": 1},
		{"fileNamePrefix": "_versions/", "daysFromUploadingToHiding": versionDays, "daysFromHidingToDeleting": 1},
		{"fileNamePrefix": "_system/uploads/", "daysFromUploadingToHiding": 1, "daysFromHidingToDeleting": 1},
		{"fileNamePrefix": "_system/shares/", "daysFromUploadingToHiding": 31, "daysFromHidingToDeleting": 1},
	}
}

func b2Cors(origins []string) []map[string]any {
	return []map[string]any{{
		"corsRuleName":      "drive-uploads",
		"allowedOrigins":    origins,
		"allowedOperations": []string{"s3_put", "s3_get", "s3_head"},
		"allowedHeaders":    []string{"content-type"},
		"exposeHeaders":     []string{"etag"},
		"maxAgeSeconds":     3600,
	}}
}

type b2Bucket struct {
	BucketID       string           `json:"bucketId"`
	BucketName     string           `json:"bucketName"`
	BucketType     string           `json:"bucketType"`
	LifecycleRules []map[string]any `json:"lifecycleRules"`
	CorsRules      []struct {
		AllowedOrigins    []string `json:"allowedOrigins"`
		AllowedOperations []string `json:"allowedOperations"`
	} `json:"corsRules"`
}

func (b *B2) buckets(filter map[string]any) ([]b2Bucket, error) {
	filter["accountId"] = b.AccountID
	var r struct {
		Buckets []b2Bucket `json:"buckets"`
	}
	err := b.call("b2_list_buckets", filter, &r)
	return r.Buckets, err
}

func (b *B2) FindBucket(name string) (*b2Bucket, error) {
	list, err := b.buckets(map[string]any{"bucketName": name})
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return &list[0], nil
}

func (b *B2) CreateBucket(name string, versionDays int) (*b2Bucket, error) {
	var bk b2Bucket
	err := b.call("b2_create_bucket", map[string]any{"accountId": b.AccountID, "bucketName": name, "bucketType": "allPrivate", "lifecycleRules": b2Lifecycle(versionDays)}, &bk)
	return &bk, err
}

// UpdateBucket sets the rules and CORS, keeping any origins the bucket already allows.
func (b *B2) UpdateBucket(bk *b2Bucket, versionDays int, origins []string) error {
	var all []string
	for _, r := range bk.CorsRules {
		for _, o := range r.AllowedOrigins {
			if o != "*" && !slices.Contains(all, o) {
				all = append(all, o)
			}
		}
	}
	for _, o := range origins {
		if !slices.Contains(all, o) {
			all = append(all, o)
		}
	}
	return b.call("b2_update_bucket", map[string]any{
		"accountId": b.AccountID, "bucketId": bk.BucketID, "bucketType": "allPrivate",
		"lifecycleRules": b2Lifecycle(versionDays), "corsRules": b2Cors(all),
	}, nil)
}

// A key that can only list, read, write and delete files in this one bucket.
func (b *B2) CreateDriveKey(bk *b2Bucket, name string) (string, string, error) {
	var k struct {
		ApplicationKeyID string `json:"applicationKeyId"`
		ApplicationKey   string `json:"applicationKey"`
	}
	err := b.call("b2_create_key", map[string]any{"accountId": b.AccountID, "capabilities": driveCapabilities, "keyName": name, "bucketId": bk.BucketID}, &k)
	return k.ApplicationKeyID, k.ApplicationKey, err
}

type bucketState struct {
	Name           string           `json:"name"`
	Private        bool             `json:"private"`
	MissingRules   []map[string]any `json:"missingRules"`
	CorsOrigins    []string         `json:"corsOrigins"`
	MissingOrigins []string         `json:"missingOrigins"`
}

func num(v any) (float64, bool) {
	f, ok := v.(float64)
	if !ok {
		if i, ok2 := v.(int); ok2 {
			return float64(i), true
		}
	}
	return f, ok
}

// What is right and what is missing on an existing bucket.
func b2State(bk *b2Bucket, versionDays int, origins []string) bucketState {
	st := bucketState{Name: bk.BucketName, Private: bk.BucketType == "allPrivate", MissingRules: []map[string]any{}, CorsOrigins: []string{}, MissingOrigins: []string{}}
	for _, want := range b2Lifecycle(versionDays) {
		found := false
		for _, r := range bk.LifecycleRules {
			if r["fileNamePrefix"] != want["fileNamePrefix"] || r["daysFromHidingToDeleting"] == nil {
				continue
			}
			w, wok := num(want["daysFromUploadingToHiding"])
			g, _ := num(r["daysFromUploadingToHiding"])
			if !wok || w == g {
				found = true
			}
		}
		if !found {
			st.MissingRules = append(st.MissingRules, want)
		}
	}
	for _, r := range bk.CorsRules {
		if slices.Contains(r.AllowedOperations, "s3_put") {
			st.CorsOrigins = append(st.CorsOrigins, r.AllowedOrigins...)
		}
	}
	for _, o := range origins {
		if !slices.Contains(st.CorsOrigins, o) && !slices.Contains(st.CorsOrigins, "*") {
			st.MissingOrigins = append(st.MissingOrigins, o)
		}
	}
	return st
}

var plainCapability = map[string]string{"listBuckets": "see its bucket", "listFiles": "list files", "readFiles": "read files", "writeFiles": "save files", "deleteFiles": "delete files"}

// Looks at a key and says what the wizard can do with it: full (makes the bucket and a limited key),
// bucket (limited to one bucket, used as it is) or unusable (with what is missing, in plain words).
func b2Inspect(keyID, key string) (map[string]any, error) {
	b, err := b2Authorize(keyID, key)
	if err != nil {
		return nil, err
	}
	u, _ := url.Parse(b.S3URL)
	region := strings.TrimSuffix(strings.TrimPrefix(u.Host, "s3."), ".backblazeb2.com")
	caps := b.Allowed.Capabilities
	info := map[string]any{"provider": "b2", "accountId": b.AccountID, "endpoint": b.S3URL, "region": region, "capabilities": caps, "bucket": nil}
	if b.Allowed.BucketName != "" {
		info["bucket"] = map[string]string{"id": b.Allowed.BucketID, "name": b.Allowed.BucketName}
	}
	if b.Allowed.NamePrefix != "" {
		info["kind"] = "unusable"
		info["missing"] = []string{"This key only reaches files starting with “" + b.Allowed.NamePrefix + "”. The drive needs the whole bucket."}
		return info, nil
	}
	hasAll := func(want []string) bool {
		for _, c := range want {
			if !slices.Contains(caps, c) {
				return false
			}
		}
		return true
	}
	if b.Allowed.BucketName == "" && hasAll(fullCapabilities) {
		list, err := b.buckets(map[string]any{})
		if err != nil {
			return nil, err
		}
		names := []string{}
		for _, bk := range list {
			names = append(names, bk.BucketName)
		}
		info["kind"], info["buckets"] = "full", names
		return info, nil
	}
	var lacking []string
	for _, c := range driveCapabilities {
		if !slices.Contains(caps, c) {
			lacking = append(lacking, c)
		}
	}
	if b.Allowed.BucketName != "" && len(lacking) == 0 {
		list, err := b.buckets(map[string]any{"bucketId": b.Allowed.BucketID})
		if err != nil || len(list) == 0 {
			return nil, fmt.Errorf("couldn’t read the bucket: %v", err)
		}
		info["kind"], info["canFixBucket"], info["bucketState"] = "bucket", slices.Contains(caps, "writeBuckets"), b2State(&list[0], 30, nil)
		return info, nil
	}
	missing := []string{}
	if b.Allowed.BucketName == "" {
		missing = append(missing, "It reaches every bucket but can’t make buckets or keys. Use a key limited to one bucket, or a full-access key.")
	}
	if len(lacking) > 0 {
		words := make([]string, len(lacking))
		for i, c := range lacking {
			words[i] = or(plainCapability[c], c)
		}
		missing = append(missing, "It can’t "+strings.Join(words, ", ")+".")
	}
	info["kind"], info["missing"] = "unusable", missing
	return info, nil
}

// ---------- Cloudflare R2 ----------

func r2Lifecycle(versionDays int) map[string]any {
	day := 86400
	rule := func(id, prefix string, days int) map[string]any {
		return map[string]any{"id": id, "enabled": true, "conditions": map[string]string{"prefix": prefix},
			"deleteObjectsTransition": map[string]any{"condition": map[string]any{"type": "Age", "maxAge": days * day}}}
	}
	return map[string]any{"rules": []map[string]any{
		rule(fmt.Sprintf("versions-%dd", versionDays), "_versions/", versionDays),
		rule("stale-uploads-1d", "_system/uploads/", 1),
		rule("shares-31d", "_system/shares/", 31),
		{"id": "abort-uploads-1d", "enabled": true, "conditions": map[string]string{"prefix": ""},
			"abortMultipartUploadsTransition": map[string]any{"condition": map[string]any{"type": "Age", "maxAge": day}}},
	}}
}

func r2Cors(origins []string) map[string]any {
	return map[string]any{"rules": []map[string]any{{
		"allowed":       map[string]any{"origins": origins, "methods": []string{"PUT", "GET", "HEAD"}, "headers": []string{"content-type"}},
		"exposeHeaders": []string{"ETag"}, "maxAgeSeconds": 3600,
	}}}
}

// A pasted Cloudflare token that may create tokens ("Create Additional Tokens"): the wizard makes the drive's
// R2 key with it, limited to the drive's bucket.
func r2InspectToken(token, accountID string) (map[string]any, error) {
	c := &CF{token: token}
	var v struct {
		Status string `json:"status"`
	}
	if err := c.get("/user/tokens/verify", &v); err != nil {
		return nil, errors.New("Cloudflare doesn’t recognise this token. Check it was copied whole.")
	}
	if v.Status != "active" {
		return map[string]any{"kind": "unusable", "missing": []string{"This token is " + or(v.Status, "not active") + "."}}, nil
	}
	var groups []struct{ ID, Name string }
	if err := c.get("/user/tokens/permission_groups", &groups); err != nil {
		return map[string]any{"kind": "unusable", "missing": []string{"This token can’t create other tokens. Make one from the “Create Additional Tokens” template, or use an R2 key limited to one bucket."}}, nil
	}
	for _, g := range groups {
		if g.Name == "Workers R2 Storage Bucket Item Write" {
			return map[string]any{"kind": "full", "provider": "r2", "accountId": accountID, "permissionGroup": g.ID}, nil
		}
	}
	return map[string]any{"kind": "unusable", "missing": []string{"Cloudflare didn’t offer the R2 bucket permission to this token."}}, nil
}

// R2's S3 credentials for the drive's bucket only; they are the new token's id and the SHA-256 of its value.
// With the sign-in token it is an account-owned token (it stays when the person who set the drive up leaves);
// with a pasted "Create Additional Tokens" token, a token of that person.
func r2CreateDriveKey(token string, accountOwned bool, accountID, group, bucket, name string) (string, string, error) {
	c := &CF{token: token}
	endpoint := "/user/tokens"
	if accountOwned {
		endpoint = "/accounts/" + accountID + "/tokens"
	}
	var t struct{ ID, Value string }
	err := c.send("POST", endpoint, map[string]any{
		"name": name,
		"policies": []map[string]any{{"effect": "allow",
			"resources":         map[string]string{fmt.Sprintf("com.cloudflare.edge.r2.bucket.%s_default_%s", accountID, bucket): "*"},
			"permission_groups": []map[string]string{{"id": group}}}},
	}, &t)
	if err != nil {
		return "", "", fmt.Errorf("Cloudflare didn’t make the key: %w", err)
	}
	sum := sha256.Sum256([]byte(t.Value))
	return t.ID, hex.EncodeToString(sum[:]), nil
}

var hex32 = regexp.MustCompile(`^[0-9a-f]{32}$`)
var hex64 = regexp.MustCompile(`^[0-9a-f]{64}$`)

// An R2 key made in the dashboard: broad (every bucket), bucket (one bucket, can read, write, list and delete)
// or unusable. Checked with a test object it writes and deletes.
func r2InspectKey(accountID, keyID, secret, bucket string) (map[string]any, error) {
	if !hex32.MatchString(keyID) || !hex64.MatchString(secret) {
		return nil, errors.New("That doesn’t look like an R2 key: the Access Key ID has 32 characters and the Secret Access Key 64.")
	}
	base := "https://" + accountID + ".r2.cloudflarestorage.com/"
	s3 := func(method, p string, body []byte) (int, string, error) {
		req, _ := http.NewRequest(method, base+p, bytes.NewReader(body))
		signV4(req, keyID, secret)
		res, err := httpClient.Do(req)
		if err != nil {
			return 0, "", err
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return res.StatusCode, string(b), nil
	}
	all, _, err := s3("GET", "", nil)
	if err != nil {
		return nil, err
	}
	if all == 401 {
		return nil, errors.New("Cloudflare doesn’t recognise this key. Check both parts were copied whole, and that it’s for this account.")
	}
	broad := all == 200
	kindOf := func() string {
		if broad {
			return "broad"
		}
		return "bucket"
	}
	if bucket == "" {
		if broad {
			return map[string]any{"kind": "broad", "provider": "r2", "accountId": accountID}, nil
		}
		return map[string]any{"kind": "unusable", "missing": []string{"This key is limited to certain buckets: type the bucket it’s for."}}, nil
	}
	probe := fmt.Sprintf("_system/setup-check-%d", time.Now().UnixMilli())
	put, putText, err := s3("PUT", bucket+"/"+probe, []byte("ok"))
	if err != nil {
		return nil, err
	}
	if put == 404 || strings.Contains(putText, "NoSuchBucket") {
		if broad {
			return map[string]any{"kind": "broad", "provider": "r2", "accountId": accountID, "bucketMissing": bucket}, nil
		}
		return map[string]any{"kind": "unusable", "missing": []string{"There is no bucket “" + bucket + "” on this account, or this key isn’t for it."}}, nil
	}
	var missing []string
	if put != 200 {
		missing = append(missing, "save files")
	} else {
		if s, _, _ := s3("GET", bucket+"/"+probe, nil); s != 200 {
			missing = append(missing, "read files")
		}
		if s, _, _ := s3("GET", bucket+"?list-type=2&max-keys=1", nil); s != 200 {
			missing = append(missing, "list files")
		}
		if s, _, _ := s3("DELETE", bucket+"/"+probe, nil); s != 204 && s != 200 {
			missing = append(missing, "delete files")
		}
	}
	if len(missing) > 0 {
		return map[string]any{"kind": "unusable", "missing": []string{"It can’t " + strings.Join(missing, ", ") + " in “" + bucket + "”. Give it Object Read & Write."}}, nil
	}
	return map[string]any{"kind": kindOf(), "provider": "r2", "accountId": accountID, "bucket": map[string]string{"name": bucket}}, nil
}

// signV4 signs an S3 request for R2 (region "auto", unsigned payload).
func signV4(req *http.Request, keyID, secret string) {
	t := time.Now().UTC()
	amz, date := t.Format("20060102T150405Z"), t.Format("20060102")
	req.Header.Set("x-amz-date", amz)
	req.Header.Set("x-amz-content-sha256", "UNSIGNED-PAYLOAD")
	q := req.URL.Query()
	keys := make([]string, 0, len(q))
	for k := range q {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	var qs []string
	for _, k := range keys {
		for _, v := range q[k] {
			qs = append(qs, url.QueryEscape(k)+"="+strings.ReplaceAll(url.QueryEscape(v), "+", "%20"))
		}
	}
	canonical := strings.Join([]string{req.Method, req.URL.EscapedPath(), strings.Join(qs, "&"),
		"host:" + req.URL.Host, "x-amz-content-sha256:UNSIGNED-PAYLOAD", "x-amz-date:" + amz, "",
		"host;x-amz-content-sha256;x-amz-date", "UNSIGNED-PAYLOAD"}, "\n")
	scope := date + "/auto/s3/aws4_request"
	h := sha256.Sum256([]byte(canonical))
	toSign := "AWS4-HMAC-SHA256\n" + amz + "\n" + scope + "\n" + hex.EncodeToString(h[:])
	mac := func(k []byte, s string) []byte { m := hmac.New(sha256.New, k); m.Write([]byte(s)); return m.Sum(nil) }
	k := mac(mac(mac(mac([]byte("AWS4"+secret), date), "auto"), "s3"), "aws4_request")
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=%s",
		keyID, scope, hex.EncodeToString(mac(k, toSign))))
}
