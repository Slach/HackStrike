FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/game-server .

FROM scratch
# CA roots для исходящих HTTPS-запросов сервера (Google OAuth token/userinfo,
# ГДД §15.52): в scratch их нет, без них Go падает с
# `x509: certificate signed by unknown authority`.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/game-server /game-server
EXPOSE 8080
ENTRYPOINT ["/game-server"]
