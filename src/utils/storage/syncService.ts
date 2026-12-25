import {
  ConfigService,
  SyncUtil,
} from "../../assets/lib/kookit-extra-browser.min";
import { isTokenExpired } from "../common";
import { getCloudConfig } from "../file/common";
import { GDRIVE_ROOT_FOLDER_NAME, GDRIVE_SERVICE, getBrowserAccessToken } from "./gdriveAuth";
import { GDriveBrowserSyncUtil } from "./gdriveBrowserSyncUtil";

class SyncService {
  private static syncUtilCache: { [key: string]: SyncUtil } = {};
  private static pickerUtilCache: { [key: string]: SyncUtil } = {};
  static async getSyncUtil() {
    let service = ConfigService.getItem("defaultSyncOption");
    if (!service) {
      return new SyncUtil("", {});
    }
    if (service === GDRIVE_SERVICE) {
      if (!this.syncUtilCache[service]) {
        // Same public surface as the bundle's SyncUtil (see gdriveBrowserSyncUtil.ts)
        this.syncUtilCache[service] = new GDriveBrowserSyncUtil({
          getAccessToken: getBrowserAccessToken,
          storage: ConfigService,
          rootFolderName: GDRIVE_ROOT_FOLDER_NAME,
        }) as unknown as SyncUtil;
      }
      return this.syncUtilCache[service];
    }
    if (!this.syncUtilCache[service] || (await isTokenExpired(service))) {
      let config = await getCloudConfig(service);

      this.syncUtilCache[service] = new SyncUtil(service, config);
    }
    return this.syncUtilCache[service];
  }
  static removeSyncUtil(service) {
    if (this.syncUtilCache[service]) {
      this.syncUtilCache[service].clearQueue();
      delete this.syncUtilCache[service];
    }
  }
  static async getPickerUtil(service: string) {
    if (!this.pickerUtilCache[service] || (await isTokenExpired(service))) {
      let config = await getCloudConfig(service);
      config.baseFolder = "";

      this.pickerUtilCache[service] = new SyncUtil(service, config);
    }
    return this.pickerUtilCache[service];
  }
  static async removePickerUtil(service: string) {
    delete this.pickerUtilCache[service];
  }
}
export default SyncService;
