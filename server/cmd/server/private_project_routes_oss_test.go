//go:build oss

package main

func init() {
	delete(routeParamsOutsideProjects, "project-folders/{id}")
}
