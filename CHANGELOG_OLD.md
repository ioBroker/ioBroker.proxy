# Older changes
## 1.3.1 (2022-06-02)
* (Apollon77) Revert the automatic WS upgrade call added in 1.3.0 because produced sometimes issues with websocket connections

## 1.3.0 (2022-05-30)
* (Apollon77) Allow to configure the maximum parallel requests by route and/or globally. Default is 10 as of now too
* (Apollon77) Try to prevent crashes by socket errors

## 1.2.2 (2021-03-07)
* (Apollon77) Fallback to "application/octet-stream" when mime type for a file could not be determined
* (Apollon77) Cut filenames when looking them up in the filesystem if "?" or "#" are included

## 1.2.1 (2020-04-14)
* (bluefox) Corrected error with access to local files

## 1.2.0 (2020-03-08)
* (Apollon77) update dependencies

## 1.1.1 (2019-07-02)
* (bluefox) Implemented simple proxy to eliminate socket.io problem

## 1.0.3 (2018-07-14)
* (bluefox) Newer mime version used

## 1.0.2 (2018-06-30)
* (bluefox) URI was decoded for usage of special chars in password and login

## 1.0.1 (2018-03-01)
* (bluefox) Fixed error: after 10 timeouts the webcam was never reachable
* (bluefox) Ready for Admin3

## 1.0.0 (2017-10-09)
* (bluefox) do not allow the error generation too fast

## 0.2.0 (2017-03-13)
* (bluefox) fix run-mode

## 0.0.1 (2017-01-09)
* (bluefox) initial commit
