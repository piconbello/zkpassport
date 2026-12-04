// main application
const http = require('node:http');
const { DynamicPortListenHelper } = require('../dynamicPort');
const { SocketIOServer } = require('../socketIOServer');
const { BonjourDiscovery } = require('../bonjourDiscovery');

class ZkPassportLifecycle {
  constructor(makeLog) {
    this._makeLog = makeLog;
    this._server = http.createServer();
    this._port = null;
    this._portPromise = new Promise((resolve, reject) => {
      this._resolvePortPromise = resolve;
    })
    this._socketIOServer = new SocketIOServer(this._makeLog);
    this._socketIOServer.attachServer(this._server);
    this._bonjourDiscovery = new BonjourDiscovery(this._makeLog);
    // Request ids the app asked us to advertise. Kept across pause/resume so
    // they can be re-advertised once the server is listening again.
    this._publishedIds = new Set();
  }

  async start() {
    if (this._server.listening) return;
    const dynamicPort = new DynamicPortListenHelper(this._makeLog, this._server);
    this._port = await dynamicPort.listen();
    this._resolvePortPromise(this._port);
    this._makeLog(`Server started on port ${this._port}`);
    for (const id of this._publishedIds) {
      this._bonjourDiscovery.publish(this._port, id);
      this._makeLog(`Re-published ${id}.local:${this._port}`);
    }
  }

  async publishDNS(id) {
    this._publishedIds.add(id);
    const port = await this._portPromise;
    if (!this._server.listening) return; // start() will publish it
    this._bonjourDiscovery.publish(this._port, id);
    this._makeLog(`Published ${id}.local:${port}`);
  }

  unpublishDNS(id) {
    this._publishedIds.delete(id);
    this._bonjourDiscovery.unpublish(this._port, id);
  }

  async stop() {
    this._bonjourDiscovery.unpublishAll();
    if (this._server.listening) this._server.close();
  }

  async destructor() {
    this._makeLog('Destructing ZkPassportLifecycle...');
    await this._bonjourDiscovery.destructor();
    await this._socketIOServer.destructor();
  }

  /** handler(event, requestUuid, payload, clientDetails) for events SDK pages send (see SocketIOServer). */
  setSdkEventHandler(handler) {
    this._sdkEventHandler = handler;
    this._socketIOServer.setSdkEventHandler(handler);
  }

  /** The port the socket server listens on, once started (null before). */
  getPort() {
    return this._server.listening ? this._port : null;
  }

  async requestSocketDataInRoom(room) {
    return this._server.listening ? await this._socketIOServer.fetchSocketDataByRoom(room) : [];
  }

  async sendProofResponseToRoom(room, proofResponseHex) {
    try {
      await this._socketIOServer.sendProofResponseToRoom(room, proofResponseHex);
      return true;
    } catch (err) {
      this._makeLog(`Error sending proof data to room ${room}: ${err.message}`);
      return false;
    }
  }
}

module.exports.ZkPassportLifecycle = ZkPassportLifecycle;