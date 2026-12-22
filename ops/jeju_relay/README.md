# Jeju relay (home machine)

제주 ITS 방화벽이 Oracle/Fly IP 를 막기 때문에, 국내 가정용 IP 를 가진 항상 켜진 Mac 이
토큰 발급과 영상 조각 전달만 맡는다. 사용자 브라우저는 Oracle 하고만 통신한다.

```
브라우저 → Oracle /jeju → (역방향 SSH 터널, 127.0.0.1:8765) → Mac relay.py → jejuits.go.kr
```

- Mac 은 Oracle 로 **나가는** SSH 연결만 쓴다(들어오는 포트 없음). relay 는 127.0.0.1 에서만 듣는다.
- relay 는 `*.jejuits.go.kr`(https, 포트 443/7001)만 가져온다. 로그에 토큰(쿼리)을 남기지 않는다.
- Mac/터널이 꺼지면 제주만 502 가 되고 다른 지역은 영향이 없다. Oracle 의 `JEJU_RELAY_URL` 을 지우면 원래 동작.
- Oracle 설정: `/etc/cctv.env` 에 `JEJU_RELAY_URL=http://127.0.0.1:8765`, 패치는 `ops/patch_jeju_relay.py`.
